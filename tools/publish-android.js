"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync, spawnSync } = require("node:child_process");
const { promisify } = require("node:util");
const { findPublishTarget } = require("./publish-targets");
const { compareVersions } = require("./publish-site");

const ROOT = path.resolve(__dirname, "..");
const OUTPUT = path.join(ROOT, "release", "android");
const GRADLE = path.join(ROOT, "android", "app", "build.gradle");
const PAGE = path.join(ROOT, "deploy", "pi-desktop-site", "site", "android");
const TARGET = findPublishTarget("personal");
const SIGNER = "e8b75f0a3b8597f150a78fd41222b82cdc5bb62483d42b198a396bf16a9d1ba9";
const sha = data => createHash("sha256").update(data).digest("hex");
const nameFor = version => "pi-remote-android-" + version + ".apk";

function releaseVersion(source, live) {
  let versionName = source.match(/versionName '([\d.]+)'/)?.[1];
  let versionCode = Number(source.match(/versionCode (\d+)/)?.[1]);
  if (!versionCode || !versionName) throw new Error("无法读取安卓版本");
  if (live) {
    if (!Number.isSafeInteger(live.versionCode) || live.versionCode < 1 || live.packageName !== "cn.pidesktop.remote")
      throw new Error("线上安卓清单格式不正确");
    if (compareVersions(versionName, live.versionName) <= 0) {
      const [a, b, c] = live.versionName.split(".").map(Number);
      versionName = [a, b, c + 1].join(".");
    }
    versionCode = Math.max(versionCode, live.versionCode + 1);
  }
  return source.replace(/versionName '[\d.]+'/, "versionName '" + versionName + "'")
    .replace(/versionCode \d+/, "versionCode " + versionCode);
}

function downloadPage(template, release) {
  const filename = nameFor(release.versionName);
  const page = template.replace(/pi-remote-android-[\d.]+\.apk/g, filename)
    .replace(/<p class="version">.*?<\/p>/, '<p class="version">v' + release.versionName +
      ' <span>·</span> Android 8.0+ <span>·</span> ' + Math.ceil(release.size / 1024) + ' KB</p>')
    .replace(/<code id="apk-sha256">[\da-f]+<\/code>/, '<code id="apk-sha256">' + release.sha256 + '</code>');
  if (!page.includes(filename + ".sha256") || !page.includes(release.sha256) || !page.includes(SIGNER)
      || !page.includes('href="../downloads/' + filename + '"')) throw new Error("下载页缺少版本或校验信息");
  return page;
}

function verifyLocal() {
  const json = fs.readFileSync(path.join(OUTPUT, "latest.json"));
  const info = JSON.parse(json);
  if (info.packageName !== "cn.pidesktop.remote" || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(info.versionName)
      || !Number.isSafeInteger(info.versionCode) || info.versionCode < 1 || info.minSdk !== 26 || info.signerSha256 !== SIGNER
      || info.size > 32 * 1024 * 1024 || json.length > 16384) throw new Error("版本、大小或签名证书不正确");
  const name = nameFor(info.versionName);
  const file = path.join(OUTPUT, name);
  const apk = fs.readFileSync(file);
  const sum = fs.readFileSync(file + ".sha256");
  if (sha(apk) !== info.sha256 || apk.length !== info.size || sum.toString().trim() !== info.sha256 + "  " + name)
    throw new Error("APK 与清单不一致");
  const { JAVA_HOME, LOCALAPPDATA, ANDROID_HOME, ANDROID_SDK_ROOT } = process.env;
  const tools = [ANDROID_HOME, ANDROID_SDK_ROOT, path.join(LOCALAPPDATA, "Android", "Sdk"),
    JAVA_HOME && path.resolve(JAVA_HOME, "..", "..", "Android", "Sdk")]
    .filter(Boolean).map(dir => path.join(dir, "build-tools", "36.0.0")).find(dir => fs.existsSync(dir));
  if (!tools) throw new Error("请指定 ANDROID_HOME");
  const run = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", windowsHide: true });
  const signer = run(JAVA_HOME ? path.join(JAVA_HOME, "bin", "java.exe") : "java",
    ["-jar", path.join(tools, "lib", "apksigner.jar"), "verify", "--print-certs", file]);
  const pkg = run(path.join(tools, "aapt2.exe"), ["dump", "badging", file]);
  if (!signer.includes("Signer #1 certificate SHA-256 digest: " + SIGNER) || signer.includes("Signer #2")
      || !pkg.includes("package: name='cn.pidesktop.remote' versionCode='" + info.versionCode + "' versionName='" + info.versionName + "'")
      || !/^minSdkVersion:'26'/m.test(pkg)) throw new Error("实际 APK 签名、版本或包名不正确");
  const page = downloadPage(fs.readFileSync(path.join(PAGE, "index.html"), "utf8"), info);
  fs.writeFileSync(path.join(OUTPUT, "index.html"), page);
  return { info, name, json, apk, sum, page: Buffer.from(page) };
}

async function publicFile(relative, optional = false) {
  const response = await fetch(TARGET.baseUrl + "/" + relative, {
    headers: { "Cache-Control": "no-cache" }, redirect: "error", signal: AbortSignal.timeout(45000),
  });
  if (response.status === 404 && optional) return null;
  if (!response.ok) throw new Error("线上读取失败 " + relative + " HTTP " + response.status);
  return Buffer.from(await response.arrayBuffer());
}

// Reuse the desktop connection manager. Credentials never go through the command line,
// a temporary key file, the renderer, the Gradle process, or the public release directory.
async function withSite(action) {
  const { app, safeStorage } = require("electron");
  const { SshManager } = require("../src/main/ssh-manager");
  const dataDir = path.join(app.getPath("userData"), "ssh");
  const manager = new SshManager({
    appRoot: ROOT, file: path.join(dataDir, "connections.json"), dataDir,
    codec: {
      encrypt() { throw new Error("发布不修改 SSH 配置"); },
      decrypt: text => safeStorage.decryptString(Buffer.from(text, "base64")),
    },
  });
  let opened;
  try {
    const entries = manager.listConnections().filter(c => require("../src/main/site-endpoints").matchesSiteHost(c.host, TARGET.host)
      && Number(c.port) === TARGET.port && c.username === TARGET.user && c.authType === "key");
    const exact = entries.filter(c => c.host === TARGET.host);
    const matches = exact.length ? exact : entries;
    if (matches.length !== 1) throw new Error("请在 PI Desktop SSH 管理中保留一条匹配个人站点的密钥连接");
    opened = await manager.executor.connect({ ...manager.resolveConnection(matches[0].id), host: TARGET.host }, { interactive: false });
    const sftp = await promisify(opened.client.sftp.bind(opened.client))();
    const remote = name => path.posix.join(TARGET.remoteRoot, name);
    const read = async name => {
      try { return await promisify(sftp.readFile.bind(sftp))(remote(name)); }
      catch (error) { if (error.code === 2) return null; throw error; }
    };
    const put = async (name, data) => {
      const temporary = name + ".part-" + process.pid;
      await promisify(sftp.writeFile.bind(sftp))(remote(temporary), data, { mode: 0o644 });
      if (!(await read(temporary))?.equals(data)) throw new Error("上传校验失败 " + name);
      await promisify(sftp.ext_openssh_rename.bind(sftp))(remote(temporary), remote(name));
      console.log("已上传", name);
    };
    await action({ read, put });
  } finally {
    opened?.close();
    await manager.shutdown();
  }
}

async function publish({ info, name, json, apk, sum, page }, { read, put }) {
  const previous = await read("android/latest.json");
  const oldPage = await read("android/index.html");
  if (!oldPage) throw new Error("未找到原安卓下载页，请核对发布目录");
  if (previous && !previous.equals(await publicFile("android/latest.json"))) {
    throw new Error("站点已切换发布目录，请使用 GitHub Actions 的 PI Remote 安卓发布流程");
  }
  if (previous) {
    const old = JSON.parse(previous);
    if (old.versionCode >= info.versionCode || compareVersions(old.versionName, info.versionName) >= 0)
      throw new Error("安卓版本必须高于线上版本");
  }
  const backup = path.join(OUTPUT, "before-" + info.versionName + "-" + Date.now());
  fs.mkdirSync(backup);
  fs.writeFileSync(path.join(backup, "index.html"), oldPage);
  if (previous) fs.writeFileSync(path.join(backup, "latest.json"), previous);
  const url = "downloads/" + name;
  const existing = await read(url);
  if (existing && !existing.equals(apk)) throw new Error("同名 APK 内容不同，请提高版本号");
  if (!existing) await put(url, apk);
  await put(url + ".sha256", sum);
  if (!(await publicFile(url)).equals(apk) || !(await publicFile(url + ".sha256")).equals(sum))
    throw new Error("线上 APK 未通过校验，保留原清单");
  for (const asset of ["page.css", "mark.svg", "download.png", "previews.js", "chat.png", "sessions.png", "night.png", "pair.png"]) {
    const data = fs.readFileSync(path.join(PAGE, asset));
    const prior = await read("android/" + asset);
    if (prior?.equals(data)) continue;
    if (prior) fs.writeFileSync(path.join(backup, asset), prior);
    await put("android/" + asset, data);
  }
  await put("android/index.html", page);
  if (!(await publicFile("android/")).equals(page)) throw new Error("下载页校验失败，保留原清单");
  await put("android/latest.json", json);
  if (!(await publicFile("android/latest.json")).equals(json)) throw new Error("请检查线上清单");
  fs.writeFileSync(path.join(PAGE, "index.html"), page);
  console.log("公网验证通过", TARGET.baseUrl + "/android/", info.versionName);
}

async function main(args) {
  const options = args.filter(arg => arg !== "--");
  const mode = options.filter(a => ["--check", "--build-only", "--deploy-only"].includes(a));
  if (mode.length > 1 || options.some(a => !mode.includes(a) && !a.startsWith("--notes="))) throw new Error("安卓发布参数无效");
  if (mode.includes("--check")) {
    await withSite(async ({ read }) => {
      const page = await read("android/index.html");
      if (!page || !page.equals(await publicFile("android/"))) throw new Error("下载页与公网不一致");
      console.log("个人站点已连接", page.toString().match(/pi-remote-android-([\d.]+)\.apk/)?.[1]);
    });
    return;
  }
  if (!mode.includes("--deploy-only")) {
    const notes = options.find(a => a.startsWith("--notes="))?.slice(8).trim() || "";
    if (notes.length > 500) throw new Error("更新说明最多 500 字");
    if (!mode.includes("--build-only")) {
      const live = await publicFile("android/latest.json", true);
      const source = fs.readFileSync(GRADLE, "utf8");
      const next = releaseVersion(source, live && JSON.parse(live));
      if (source !== next) fs.writeFileSync(GRADLE, next);
    }
    const ps = ["-NoProfile", "-NonInteractive", "-File", path.join(ROOT, "android", "build-release.ps1")];
    if (notes) ps.push("-Notes", notes);
    const shell = spawnSync("pwsh.exe", ["-Version"], { windowsHide: true }).status === 0 ? "pwsh.exe" : "powershell.exe";
    execFileSync(shell, ps, { windowsHide: true, stdio: "inherit", cwd: ROOT });
  }
  const release = verifyLocal();
  console.log("已验证本地版本", release.name, release.info.sha256);
  if (!mode.includes("--build-only")) await withSite(site => publish(release, site));
}

if (process.versions.electron && process.type === "browser") {
  const { app } = require("electron");
  console.log("PI Remote 安卓发布工具");
  app.setName("pi-desktop");
  app.setPath("userData", path.join(app.getPath("appData"), app.getName()));
  app.disableHardwareAcceleration();
  const entry = process.argv.findIndex(arg => path.basename(arg) === "publish-android.js");
  app.whenReady().then(() => main(process.argv.slice(entry + 1))).then(() => app.exit(0), error => {
    console.error("安卓发布失败", error.message);
    app.exit(1);
  });
} else if (require.main === module) {
  const args = process.argv.slice(2);
  if (args.includes("--build-only")) {
    main(args).catch(error => { console.error(error.message); process.exitCode = 1; });
  } else {
    // Select the same Windows safeStorage profile before Chromium initializes.
    const profile = path.join(process.env.APPDATA, "pi-desktop");
    const run = spawnSync(require("electron"), ["--user-data-dir=" + profile, __filename, ...args],
      { windowsHide: true, stdio: "inherit" });
    if (run.error) throw run.error;
    process.exitCode = run.status ?? 1;
  }
}

module.exports = { releaseVersion, downloadPage, publish };
