// PI 同步协议。凭据只随主进程发往用户确认的服务地址，禁止跟随重定向。
"use strict";

const { promisify } = require("node:util");
const gzip = promisify(require("node:zlib").gzip);
const REQUEST_MS = 120_000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const ITEM_KEY = /^(?:chat-[0-9a-f]{64}|prefs-[a-z0-9-]+)$/;

/** 规范化服务根地址。只允许 HTTPS 和供本机自建服务使用的回环 HTTP。 */
function serverUrl(input) {
  if (typeof input !== "string" || !URL.canParse(input)) throw new Error("同步服务器地址无效");
  const url = new URL(input);
  const local = url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname);
  if (!local && url.protocol !== "https:") throw new Error("请使用 HTTPS 同步服务器");
  if (url.username || url.password || url.search || url.hash) throw new Error("服务器地址不能带有凭据、查询或片段");
  return url.href.replace(/\/+$/, "");
}

/** 校验账号和设备标识，避免使用响应中的任意文本拼接路径。 */
function validId(id) {
  if (typeof id !== "string" || !ACCOUNT_ID.test(id)) throw new Error("账号或设备编号无效");
  return id;
}

/** 校验设备令牌格式，防止把连接码中的其他字段作为请求头。 */
function tokenValue(value) {
  if (typeof value !== "string" || !/^pi_[A-Za-z0-9_-]+$/.test(value)) throw new Error("PI 设备密钥格式无效");
  return value;
}

/** 解析账号请求或 URL#密钥。连接码自带地址，仅向该地址验证密钥。 */
function loginTarget(input) {
  if (input.action !== "key") return { server: serverUrl(input.server) };
  if (typeof input.key !== "string") throw new Error("请输入设备密钥");
  const key = input.key.trim();
  const split = key.indexOf("#");
  const server = serverUrl(split < 0 ? input.server : key.slice(0, split));
  return { server, token: tokenValue(key.slice(split + 1)) };
}

/** 仅暴露供设备管理使用的显示字段，拒绝缺少当前设备的响应。 */
function deviceList(data, account) {
  if (validId(data.id) !== account || !Array.isArray(data.devices)) throw new Error("同步账号信息不匹配");
  const devices = data.devices.map(({ id, label, created, current }) => {
    if (typeof label !== "string" || !Number.isSafeInteger(created) || typeof current !== "boolean") {
      throw new Error("设备列表无效");
    }
    return { id: validId(id), label, created, current };
  });
  if (devices.filter(item => item.current).length !== 1) throw new Error("无法确认本机设备");
  return devices;
}

/** 读取非负版本号，增量记录必须有正式版本。 */
function revision(value, minimum = 1) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error("服务器版本号异常，请检查同步数据");
  return value;
}

/** 校验增量清单，禁止在中途回退游标或拿响应内路径发请求。 */
function changes(result, since) {
  const seq = revision(result.seq, since);
  if (!Array.isArray(result.items)) throw new Error("同步清单无效");
  const seen = new Set();
  const items = result.items.map(({ key, rev, deleted }) => {
    if (!ITEM_KEY.test(key) || typeof key !== "string" || seen.has(key) || typeof deleted !== "boolean") {
      throw new Error("同步记录标识无效");
    }
    if (revision(rev, since + 1) > seq) throw new Error("同步版本超过清单版本");
    seen.add(key);
    return { key, rev, deleted };
  });
  return { seq, items };
}

/** 检查 HTTP 状态和正文类型。超限错误可独立归属到具体会话。 */
async function responseBody(response) {
  const tooLarge = 413;
  if (response.status === tooLarge) {
    const error = new Error("单条同步记录超过服务器大小上限");
    error.code = "SYNC_ITEM_TOO_LARGE";
    throw error;
  }
  if (!response.headers.get("content-type")?.includes("application/json")) {
    throw new Error("同步服务未返回 JSON，请核对服务器地址（HTTP " + response.status + "）");
  }
  const result = await response.json();
  if (!response.ok) throw new Error(typeof result?.error === "string" ? result.error : "同步失败 HTTP " + response.status);
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new Error("同步服务器响应无效");
  return result;
}

/** 通过注入的 fetch 发送受限请求，返回解析后的 JSON，网络和业务错误向调用者抛出。 */
function createClient(target, fetchImpl) {
  const server = serverUrl(target.server);
  const auth = target.token ? { Authorization: "Bearer " + tokenValue(target.token) } : {};

  /** 将会话压缩后上传。非 JSON 错误只显示状态码，避免把代理 HTML 当作提示。 */
  async function request(route, data, method = data === undefined ? "GET" : "POST") {
    const body = data === undefined ? undefined : JSON.stringify(data);
    const compress = method === "PUT";
    const headers = { ...auth, "Content-Type": "application/json", ...(compress && { "Content-Encoding": "gzip" }) };
    const response = await fetchImpl(server + route, {
      method, headers, body: compress ? await gzip(body) : body, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
    });
    return responseBody(response);
  }

  return {
    request,
    changes: async since => changes(await request("/changes?since=" + since), since),
    get: async ({ key, rev }) => {
      const result = await request("/items/" + key);
      if (result.rev !== rev) throw new Error("其他设备刚更新了记录，请重新同步");
      if (!result.data || typeof result.data !== "object" || Array.isArray(result.data)) throw new Error("同步正文无效");
      return result.data;
    },
    put: async (key, rev, data) => revision((await request("/items/" + key, { rev, data }, "PUT")).rev, rev + 1),
  };
}

module.exports = { createClient, deviceList, loginTarget, serverUrl, tokenValue, validId };
