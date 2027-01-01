"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const PRODUCT_NAME = "PI Desktop";
const BUNDLE_ID = "com.cortexkit.pi-desktop";

function run(command, args, label, options = {}) {
  const result = spawnSync(command, args, {
    stdio: options.capture ? "pipe" : "inherit",
    encoding: options.capture ? "utf8" : undefined,
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? String(result.stderr || result.stdout || "").trim() : "";
    throw new Error(`${label}失败${detail ? `：${detail}` : `（退出码 ${result.status}）`}`);
  }
  return result;
}

function plistSet(plist, key, value) {
  run("/usr/bin/plutil", ["-replace", key, "-string", value, plist], `写入 ${key}`);
}

function renameExecutable(contents, oldName, newName) {
  const oldFile = path.join(contents, "MacOS", oldName);
  const newFile = path.join(contents, "MacOS", newName);
  if (!fs.existsSync(oldFile)) throw new Error(`缺少 macOS 可执行文件：${oldFile}`);
  fs.renameSync(oldFile, newFile);
  fs.chmodSync(newFile, 0o755);
}

function helperIdentity(suffix) {
  return suffix ? `${BUNDLE_ID}.helper.${suffix.replace(/[()]/g, "")}` : `${BUNDLE_ID}.helper`;
}

function brandHelper(frameworksDir, suffix) {
  const oldName = `Electron Helper${suffix ? ` (${suffix})` : ""}`;
  const newName = `${PRODUCT_NAME} Helper${suffix ? ` (${suffix})` : ""}`;
  const oldApp = path.join(frameworksDir, `${oldName}.app`);
  if (!fs.existsSync(oldApp)) return;
  const contents = path.join(oldApp, "Contents");
  const plist = path.join(contents, "Info.plist");
  renameExecutable(contents, oldName, newName);
  plistSet(plist, "CFBundleExecutable", newName);
  plistSet(plist, "CFBundleName", newName);
  plistSet(plist, "CFBundleDisplayName", newName);
  plistSet(plist, "CFBundleIdentifier", helperIdentity(suffix));
  fs.renameSync(oldApp, path.join(frameworksDir, `${newName}.app`));
}

function brandApp(appPath, options) {
  const contents = path.join(appPath, "Contents");
  const plist = path.join(contents, "Info.plist");
  // 包管理器可能未保留 node-pty 辅助进程的可执行权限，签名前修正。
  fs.chmodSync(path.join(contents, "Resources", "app", "node_modules", "node-pty", "prebuilds",
    "darwin-" + process.arch, "spawn-helper"), 0o755);
  renameExecutable(contents, "Electron", PRODUCT_NAME);
  for (const suffix of ["", "GPU", "Plugin", "Renderer"]) {
    brandHelper(path.join(contents, "Frameworks"), suffix);
  }
  plistSet(plist, "CFBundleExecutable", PRODUCT_NAME);
  plistSet(plist, "CFBundleDisplayName", PRODUCT_NAME);
  plistSet(plist, "CFBundleName", PRODUCT_NAME);
  plistSet(plist, "CFBundleIdentifier", BUNDLE_ID);
  plistSet(plist, "CFBundleShortVersionString", options.version);
  plistSet(plist, "CFBundleVersion", options.version);
  plistSet(plist, "CFBundleIconFile", options.iconName);
  if (spawnSync("/usr/bin/plutil", ["-extract", "ElectronAsarIntegrity", "xml1", "-o", "-", plist]).status === 0) {
    run("/usr/bin/plutil", ["-remove", "ElectronAsarIntegrity", plist], "移除默认应用完整性记录");
  }
}

function generateIcns(sourcePng, outputFile) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-icon-"));
  const iconset = path.join(tempRoot, "pi-desktop.iconset");
  fs.mkdirSync(iconset);
  const sizes = [[16, "icon_16x16.png"], [32, "icon_16x16@2x.png"], [32, "icon_32x32.png"],
    [64, "icon_32x32@2x.png"], [128, "icon_128x128.png"], [256, "icon_128x128@2x.png"],
    [256, "icon_256x256.png"], [512, "icon_256x256@2x.png"], [512, "icon_512x512.png"],
    [1024, "icon_512x512@2x.png"]];
  try {
    for (const [size, name] of sizes) {
      run("/usr/bin/sips", ["-z", String(size), String(size), sourcePng, "--out", path.join(iconset, name)], "生成应用图标");
    }
    fs.rmSync(outputFile, { force: true });
    run("/usr/bin/iconutil", ["-c", "icns", iconset, "-o", outputFile], "生成 ICNS");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function signApp(appPath, entitlements) {
  const identity = String(process.env.PI_MAC_SIGN_IDENTITY || process.env.CSC_NAME || "").trim();
  const args = ["--force", "--deep", "--sign", identity || "-"];
  if (identity) args.push("--options", "runtime", "--timestamp", "--entitlements", entitlements);
  args.push(appPath);
  run("/usr/bin/codesign", args, identity ? "签名 macOS 应用" : "临时签名 macOS 应用");
  run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], "校验应用签名");
  return identity;
}

function zipApp(appPath, zipPath) {
  fs.rmSync(zipPath, { force: true });
  run("/usr/bin/ditto", ["-c", "-k", "--sequesterRsrc", "--keepParent", appPath, zipPath], "压缩 macOS 应用");
  return zipPath;
}

function notarize(file) {
  const profile = String(process.env.PI_MAC_NOTARY_PROFILE || process.env.APPLE_NOTARY_PROFILE || "").trim();
  if (!profile) throw new Error("Apple 公证需要 PI_MAC_NOTARY_PROFILE 或 APPLE_NOTARY_PROFILE");
  run("/usr/bin/xcrun", ["notarytool", "submit", file, "--keychain-profile", profile, "--wait"], "Apple 公证");
}

function notarizeApp(appPath) {
  const profile = process.env.PI_MAC_NOTARY_PROFILE || process.env.APPLE_NOTARY_PROFILE;
  if (process.env.PI_MAC_NOTARIZE !== "1" && !profile) return;
  if (!process.env.PI_MAC_SIGN_IDENTITY && !process.env.CSC_NAME) throw new Error("Apple 公证需要代码签名身份");
  const archive = path.join(os.tmpdir(), `pi-desktop-notary-${process.pid}.zip`);
  try {
    zipApp(appPath, archive);
    notarize(archive);
    run("/usr/bin/xcrun", ["stapler", "staple", appPath], "装订应用公证票据");
  } finally {
    fs.rmSync(archive, { force: true });
  }
}

function createDmg(appPath, dmgPath, volumeName = PRODUCT_NAME) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-dmg-"));
  try {
    fs.cpSync(appPath, path.join(stage, path.basename(appPath)), { recursive: true, verbatimSymlinks: true });
    fs.symlinkSync("/Applications", path.join(stage, "Applications"));
    fs.rmSync(dmgPath, { force: true });
    run("/usr/bin/hdiutil", ["create", "-volname", volumeName, "-srcfolder", stage, "-ov", "-format", "UDZO",
      "-imagekey", "zlib-level=1", dmgPath], "生成 DMG");
    const identity = String(process.env.PI_MAC_SIGN_IDENTITY || process.env.CSC_NAME || "").trim();
    if (identity) run("/usr/bin/codesign", ["--force", "--timestamp", "--sign", identity, dmgPath], "签名 DMG");
    if (process.env.PI_MAC_NOTARIZE === "1" || process.env.PI_MAC_NOTARY_PROFILE || process.env.APPLE_NOTARY_PROFILE) {
      notarize(dmgPath);
      run("/usr/bin/xcrun", ["stapler", "staple", dmgPath], "装订 DMG 公证票据");
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return dmgPath;
}

module.exports = {
  BUNDLE_ID,
  PRODUCT_NAME,
  brandApp,
  createDmg,
  generateIcns,
  notarizeApp,
  signApp,
  zipApp,
};
