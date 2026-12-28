"use strict";

const { execFile } = require("node:child_process");
const { verifyManifest } = require("./update-signature");

// 仅此渠道使用 GitHub 登录和独立公钥。配置文件、清单均不能指定凭据接收方。
const REPOSITORY = "xun2peng2-byte/pi-desktop";
const RELEASES = "https://api.github.com/repos/" + REPOSITORY + "/releases";
const GITHUB_LATEST = RELEASES + "/latest";
const GITHUB_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAtaDZVwTjsBis2SZmvQtyvWXUngWCm3/EjD9Sny9qwN8=
-----END PUBLIC KEY-----
`;
const LOGIN_HELP = "请用 Git 登录有此私有仓库读取权限的 GitHub 账号，或设置 PI_DESKTOP_GITHUB_TOKEN。";
const CDN = new Set(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"]);

function getCredential() {
  if (process.env.PI_DESKTOP_GITHUB_TOKEN?.trim()) return process.env.PI_DESKTOP_GITHUB_TOKEN.trim();
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
    delete env.GIT_ASKPASS;
    delete env.SSH_ASKPASS;
    // 在应用目录执行，避免读取用户当前项目的仓库级 credential.helper。
    const child = execFile("git", ["-c", "credential.interactive=false", "credential", "fill"], {
      cwd: __dirname, env, windowsHide: true, timeout: 15000, maxBuffer: 65536, encoding: "utf8",
    }, (error, stdout) => {
      const token = !error && stdout.match(/^password=(.+)$/m)?.[1];
      if (!token) reject(new Error(LOGIN_HELP));
      else resolve(token);
    });
    child.stdin.on("error", () => { /* 进程退出由回调处理 */ });
    child.stdin.end("url=https://github.com/" + REPOSITORY + ".git\n\n");
  });
}

function assetUrl(asset) {
  if (!Number.isSafeInteger(asset?.id) || asset.id < 1 || asset.state !== "uploaded") {
    throw new Error("GitHub Release 附件不存在或尚未上传完成");
  }
  return RELEASES + "/assets/" + asset.id;
}

async function request(url, token, timeout, fetchFn) {
  const binary = url !== GITHUB_LATEST;
  const id = url.slice((RELEASES + "/assets/").length);
  if (binary && (!/^[1-9]\d*$/.test(id) || url !== RELEASES + "/assets/" + id)) {
    throw new Error("GitHub 更新地址无效");
  }
  const signal = AbortSignal.timeout(timeout);
  const headers = {
    "User-Agent": "pi-desktop-updater",
    Accept: binary ? "application/octet-stream" : "application/vnd.github+json",
    Authorization: "Bearer " + token,
  };
  let response = await fetchFn(url, { headers, redirect: "manual", signal });
  if (binary && response.status === 302) {
    const target = new URL(response.headers.get("location"));
    if (!CDN.has(target.origin) || target.username || target.password) throw new Error("GitHub 下载重定向地址无效");
    // CDN 地址自带临时签名。禁止携带仓库凭据，也不将临时地址交给渲染进程。
    response = await fetchFn(target.href, { redirect: "error", signal });
  }
  if (response.status === 404 && !binary) {
    throw new Error("没有可见的 GitHub 正式版。" + LOGIN_HELP);
  }
  if ([401, 403].includes(response.status)) throw new Error("GitHub 拒绝访问。" + LOGIN_HELP);
  if (response.status !== 200) throw new Error("GitHub HTTP " + response.status);
  return response;
}

async function githubCandidate({ credential = getCredential, fetchFn = fetch, publicKey = GITHUB_PUBLIC_KEY } = {}) {
  const token = await credential();
  const release = await (await request(GITHUB_LATEST, token, 20000, fetchFn)).json();
  if (release.draft || release.prerelease || !Array.isArray(release.assets)) throw new Error("GitHub 正式版信息无效");
  const metadata = release.assets.find((asset) => asset.name === "latest.json");
  const url = assetUrl(metadata);
  if (metadata.size < 1 || metadata.size > 128 * 1024) throw new Error("GitHub 更新清单大小异常");
  const manifest = await (await request(url, token, 20000, fetchFn)).json();
  verifyManifest(manifest, publicKey);
  if (manifest.platform !== process.platform || manifest.arch !== process.arch || manifest.packageType !== "app-files") {
    throw new Error("GitHub 更新包平台或类型不匹配");
  }
  if (release.tag_name !== "v" + manifest.version || manifest.url !== "app-" + manifest.version + ".zip") {
    throw new Error("GitHub 发布版本或附件名与签名清单不符");
  }
  const file = release.assets.find((asset) => asset.name === manifest.url);
  const packageUrl = assetUrl(file);
  if (file.size !== manifest.size) throw new Error("GitHub 更新包大小与签名清单不符");
  return { manifestUrl: GITHUB_LATEST, manifest, packageUrl, error: null };
}

async function downloadGithubAsset(url) {
  return request(url, await getCredential(), 15 * 60 * 1000, fetch);
}

module.exports = { GITHUB_LATEST, GITHUB_PUBLIC_KEY, githubCandidate, downloadGithubAsset };
