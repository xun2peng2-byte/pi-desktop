// 从 GitHub 正式发布读取已签名的跨平台清单，按本机平台选择更新资产。
"use strict";

const crypto = require("node:crypto");
const { execFile } = require("node:child_process");
const { verifyManifest } = require("./update-signature");

// 仅此渠道使用 GitHub 登录和独立公钥。配置文件、清单均不能指定凭据接收方。
const REPOSITORY = "xun2peng2-byte/pi-desktop";
const RELEASES = "https://api.github.com/repos/" + REPOSITORY + "/releases";
const GITHUB_LATEST = RELEASES + "/latest";
const LIST = RELEASES + "?per_page=30";
const GITHUB_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAtaDZVwTjsBis2SZmvQtyvWXUngWCm3/EjD9Sny9qwN8=
-----END PUBLIC KEY-----
`;
const LOGIN_HELP = "请确认有权读取此仓库，必要时设置 PI_DESKTOP_GITHUB_TOKEN。";
const CDN = new Set(["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"]);
const MAX_MANIFEST_CACHE = 16;

// 按 fetchFn 隔离缓存：生产环境共用 globalThis.fetch 命中 ETag/304，测试注入的 mock 互不污染。
const cacheByFetch = new WeakMap();

function cacheFor(fetchFn) {
  if (typeof fetchFn !== "function") return { list: null, manifests: new Map() };
  let state = cacheByFetch.get(fetchFn);
  if (!state) {
    state = { list: null, manifests: new Map() };
    cacheByFetch.set(fetchFn, state);
  }
  return state;
}

function resetGithubUpdateCache(fetchFn = fetch) {
  if (typeof fetchFn === "function") cacheByFetch.delete(fetchFn);
}

function authFingerprint(token) {
  return token ? crypto.createHash("sha256").update(String(token)).digest("hex").slice(0, 16) : "anon";
}

function publicKeyFingerprint(publicKey) {
  if (typeof publicKey === "string") {
    return crypto.createHash("sha256").update(publicKey).digest("hex").slice(0, 16);
  }
  if (publicKey && typeof publicKey.export === "function") {
    const pem = publicKey.export({ format: "pem", type: "spki" });
    return crypto.createHash("sha256").update(pem).digest("hex").slice(0, 16);
  }
  return "custom";
}

/** 公开发布不依赖系统 Git。Windows 私有渠道仍可使用已有凭据。 */
function getCredential() {
  return process.env.PI_DESKTOP_GITHUB_TOKEN?.trim() || null;
}

function gitCredential() {
  if (process.platform === "darwin") return null;
  return new Promise(resolve => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
    delete env.GIT_ASKPASS;
    delete env.SSH_ASKPASS;
    // 在应用目录执行，避免读取用户当前项目的仓库级 credential.helper。
    const child = execFile("git", ["-c", "credential.interactive=false", "credential", "fill"], {
      cwd: __dirname, env, windowsHide: true, timeout: 15000, maxBuffer: 65536, encoding: "utf8",
    }, (error, stdout) => {
      const token = !error && stdout.match(/^password=(.+)$/m)?.[1];
      resolve(token || null);
    });
    child.stdin?.on("error", () => { /* 进程退出由回调处理 */ });
    child.stdin?.end("url=https://github.com/" + REPOSITORY + ".git\n\n");
  });
}

/** 仅使用 GitHub 返回的整数附件编号构造 API 地址。 */
function assetUrl(asset) {
  if (!Number.isSafeInteger(asset?.id) || asset.id < 1 || asset.state !== "uploaded") {
    throw new Error("GitHub Release 附件不存在或尚未上传完成");
  }
  return RELEASES + "/assets/" + asset.id;
}

/** 确认接收凭据的地址只可能是当前仓库的附件端点。 */
function checkAssetAddress(url) {
  const prefix = RELEASES + "/assets/";
  if (!url.startsWith(prefix) || !/^[1-9]\d*$/.test(url.slice(prefix.length))) throw new Error("GitHub 更新地址无效");
}

/** 请求固定仓库的发布列表或附件，跳转至分发站点前移除所有凭据。 */
async function request(url, token, { timeout, fetchFn, etag = null }) {
  const binary = url !== LIST;
  if (binary) checkAssetAddress(url);
  const signal = AbortSignal.timeout(timeout);
  const headers = {
    "User-Agent": "pi-desktop-updater",
    Accept: binary ? "application/octet-stream" : "application/vnd.github+json",
    ...(token ? { Authorization: "Bearer " + token } : {}),
    ...(!binary && etag ? { "If-None-Match": etag } : {}),
  };
  let response = await fetchFn(url, { headers, redirect: "manual", signal });
  if (!token && [401, 403, 404].includes(response.status) && process.platform === "win32") {
    const saved = await gitCredential();
    if (saved) {
      await response.body?.cancel();
      // 切换为已认证凭据时不再携带匿名 ETag。
      return request(url, saved, { timeout, fetchFn });
    }
  }
  if (binary && response.status === 302) {
    const target = new URL(response.headers.get("location"));
    if (!CDN.has(target.origin) || target.username || target.password) throw new Error("GitHub 下载重定向地址无效");
    // CDN 地址自带临时签名。禁止携带仓库凭据，也不将临时地址交给渲染进程。
    response = await fetchFn(target.href, { redirect: "error", signal });
  }
  return requireSuccess(response, binary, token);
}

/** 把 GitHub 的权限、配额和 HTTP 异常转换为更新对话框可读的错误。 */
function requireSuccess(response, binary, token) {
  if (!binary && response.status === 304) return response;
  if (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0") {
    throw new Error("此网络的 GitHub 更新检查次数已用完，请一小时后重试。可以继续使用当前版本。");
  }
  if (!token && [401, 403, 404].includes(response.status)) {
    throw new Error("暂时无法访问 GitHub 发布页，请检查网络后重试。可以继续使用当前版本。");
  }
  if (response.status === 404 && !binary) {
    throw new Error("没有可见的 GitHub 正式版。" + LOGIN_HELP);
  }
  if ([401, 403].includes(response.status)) throw new Error("GitHub 拒绝访问。" + LOGIN_HELP);
  if (response.status !== 200) throw new Error("GitHub HTTP " + response.status);
  return response;
}

const CHECK_TIMEOUT_MS = 20_000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_MANIFEST_BYTES = 128 * 1024;
const SHA256 = /^[a-f0-9]{64}$/i;

/** 使用 ETag / If-None-Match 拉取发布列表；304 命中时零额度复用缓存列表。 */
async function fetchReleases(token, { timeout, fetchFn }) {
  const state = cacheFor(fetchFn);
  const authKey = authFingerprint(token);
  const cached = state.list && state.list.authKey === authKey ? state.list : null;
  let response;
  try {
    response = await request(LIST, token, { timeout, fetchFn, etag: cached?.etag || null });
  } catch (error) {
    // 403 限流保留 ETag，确保后续 304 零额度检查仍有效；权限/404 异常则失效缓存。
    const msg = String(error?.message || "");
    if (!msg.includes("检查次数已用完") && /拒绝访问|没有可见|无法访问/.test(msg)) {
      state.list = null;
      state.manifests.clear();
    }
    throw error;
  }
  if (response.status === 304) {
    await response.body?.cancel();
    if (cached && Array.isArray(cached.releases)) {
      const nextEtag = response.headers?.get?.("etag");
      if (nextEtag) cached.etag = nextEtag;
      return { releases: cached.releases, state, authKey };
    }
    state.list = null;
    response = await request(LIST, token, { timeout, fetchFn });
  }
  const releases = await response.json();
  if (!Array.isArray(releases)) {
    state.list = null;
    throw new Error("GitHub 发布列表格式无效");
  }
  state.list = { authKey, etag: response.headers?.get?.("etag") || null, releases };
  return { releases, state, authKey };
}

/** 取得含本机所需附件的最高正式版（Mac 包晚于 Windows 补发）和已验签清单，先核对标签再读取其中的任一平台描述。 */
async function signedRelease(token, options) {
  const transport = { timeout: CHECK_TIMEOUT_MS, fetchFn: options.fetchFn };
  const { releases, state, authKey } = await fetchReleases(token, transport);
  const release = releases.filter(r => !r.draft && !r.prerelease && /^v\d+\.\d+\.\d+$/.test(r.tag_name)
    && options.required.every(name => r.assets?.some(a => a.name === name)))
    .sort((a, b) => b.tag_name.localeCompare(a.tag_name, "en", { numeric: true }))[0];
  if (!release) throw new Error("没有可见的 GitHub 正式版。" + LOGIN_HELP);
  const metadata = release.assets.find(asset => asset.name === "latest.json");
  if (!Number.isSafeInteger(metadata.size) || metadata.size < 1 || metadata.size > MAX_MANIFEST_BYTES) {
    throw new Error("GitHub 更新清单大小异常");
  }
  const manifestUrl = assetUrl(metadata);
  const manifestKey = [
    release.tag_name,
    metadata.id,
    metadata.updated_at || "",
    metadata.size,
    publicKeyFingerprint(options.publicKey),
    authKey,
  ].join(":");
  const cachedManifest = state.manifests.get(manifestKey);
  if (cachedManifest) return { release, signed: cachedManifest };
  const raw = await (await request(manifestUrl, token, transport)).json();
  const signed = verifyManifest(raw, options.publicKey);
  if (release.tag_name !== "v" + signed.version) throw new Error("GitHub 发布版本与签名清单不符");
  if (state.manifests.size >= MAX_MANIFEST_CACHE) {
    state.manifests.delete(state.manifests.keys().next().value);
  }
  state.manifests.set(manifestKey, signed);
  return { release, signed };
}

/** 只有签名中列出的对应架构 DMG 可以进入手动安装流程，不复用 Windows 补丁字段。 */
function macInstaller(signed, arch) {
  if (!["arm64", "x64"].includes(arch)) throw new Error("不支持此 Mac 架构");
  const item = signed.macos?.[arch];
  if (item?.url !== "pi-desktop-mac-" + arch + ".dmg") throw new Error("签名清单缺少此 Mac 的安装包");
  if (!Number.isSafeInteger(item.size) || item.size <= 0 || typeof item.sha256 !== "string" || !SHA256.test(item.sha256)) {
    throw new Error("Mac 安装包大小或摘要无效");
  }
  return {
    platform: "darwin", arch, packageType: "mac-dmg", version: signed.version, notes: signed.notes,
    url: item.url, size: item.size, sha256: item.sha256,
  };
}

/** 选择 Windows 全量或增量文件，校验平台、文件名和基准包完整性字段。 */
function windowsPackage(signed, arch) {
  if (signed.platform !== "win32" || signed.arch !== arch || signed.packageType !== "app-files") {
    throw new Error("GitHub 更新包平台或类型不匹配");
  }
  const delta = signed.delta;
  const manifest = delta ? { ...signed, packageType: "app-delta", base: delta.base,
    url: delta.url, size: delta.size, sha256: delta.sha256 } : signed;
  if (manifest.url !== (delta ? "patch-" : "app-") + signed.version + ".zip") throw new Error("GitHub 附件名与签名清单不符");
  if (!delta) return { manifest };
  return { manifest, base: deltaBase(manifest) };
}

/** 验证增量和对应基准的大小及摘要，返回基准包的稳定地址。 */
function deltaBase(manifest) {
  const ref = manifest.base;
  if (!Number.isSafeInteger(ref?.size) || ref.size <= 0 || !SHA256.test(ref.sha256)
    || !SHA256.test(manifest.sha256) || !Number.isSafeInteger(manifest.size) || manifest.size <= 0) {
    throw new Error("增量更新或基准包信息无效");
  }
  return { size: ref.size, sha256: ref.sha256, url: assetUrl({ id: ref.assetId, state: "uploaded" }) };
}

/** 用注入的网络、密钥和平台信息选择更新，返回稳定的附件 API 地址，不暴露下载令牌。 */
async function githubCandidate({ credential = getCredential, fetchFn = fetch, publicKey = GITHUB_PUBLIC_KEY,
  platform = process.platform, arch = process.arch } = {}) {
  if (!["darwin", "win32"].includes(platform)) throw new Error("GitHub 不支持此平台更新");
  const required = ["latest.json", ...(platform === "darwin" ? ["pi-desktop-mac-" + arch + ".dmg"] : [])];
  const { release, signed } = await signedRelease(await credential(), { fetchFn, publicKey, required });
  const { manifest, base } = platform === "darwin" ? { manifest: macInstaller(signed, arch) } : windowsPackage(signed, arch);
  const file = release.assets.find(asset => asset.name === manifest.url);
  const packageUrl = assetUrl(file);
  if (file.size !== manifest.size) throw new Error("GitHub 更新包大小与签名清单不符");
  return { manifestUrl: GITHUB_LATEST, manifest, packageUrl, base, error: null };
}

/** 从已选定的 GitHub 附件 API 下载，和检查阶段采用同一认证规则。 */
async function downloadGithubAsset(url) {
  return request(url, await getCredential(), { timeout: DOWNLOAD_TIMEOUT_MS, fetchFn: fetch });
}

module.exports = { GITHUB_LATEST, GITHUB_PUBLIC_KEY, githubCandidate, downloadGithubAsset, resetGithubUpdateCache };
