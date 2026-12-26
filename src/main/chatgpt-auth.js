"use strict";

// OpenAI Sign in with ChatGPT for open-source apps. The login runs only in
// the main process. The renderer never receives the callback URL or tokens.
const { createHash, createPublicKey, randomBytes, verify } = require("node:crypto");
const http = require("node:http");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const ISSUER = "https://auth.openai.com";
const RESOURCE = "https://api.openai.com/v1";
const DYNAMIC = "dynamic_agent_client";
const DIRECT_SCOPE = "chatgpt.tokens.use.direct";
const CALLBACK = "/auth/callback";
const random = () => randomBytes(32).toString("base64url");
const nonempty = (v) => typeof v === "string" && !!v.trim();

async function request(url, options) {
  const timeout = AbortSignal.timeout(15000);
  const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
  try {
    return await fetch(url, { ...options, redirect: "error", signal });
  } catch {
    options.signal?.throwIfAborted();
    throw new Error("无法连接 OpenAI 授权服务，请检查网络和系统代理。");
  }
}

async function verifyIdentity(idToken, clientId, nonce, signal) {
  const invalid = new Error("ChatGPT 身份校验失败，请重新授权。");
  if (!nonempty(idToken)) throw invalid;
  const parts = idToken.split(".");
  if (parts.length !== 3 || !parts.every(p => /^[A-Za-z0-9_-]+$/.test(p))) throw invalid;
  let header, claims;
  try {
    [header, claims] = parts.slice(0, 2).map(p => JSON.parse(Buffer.from(p, "base64url").toString("utf8")));
  } catch { throw invalid; }
  if (header?.alg !== "RS256" || !nonempty(header.kid) || header.crit) throw invalid;
  const res = await request(ISSUER + "/.well-known/jwks.json", { signal });
  const keys = res.ok && (await res.json().catch(() => null))?.keys;
  if (!Array.isArray(keys)) throw new Error("无法获取 OpenAI 身份验证公钥，请检查网络后重试。");
  const key = keys.find(k => k.kid === header.kid && k.kty === "RSA" &&
    (!k.use || k.use === "sig") && (!k.alg || k.alg === "RS256"));
  if (!key || !verify("RSA-SHA256", Buffer.from(parts[0] + "." + parts[1]),
    createPublicKey({ key, format: "jwk" }), Buffer.from(parts[2], "base64url"))) throw invalid;
  const audiences = [claims?.aud].flat();
  const now = Date.now() / 1000;
  if (claims?.iss !== ISSUER || !audiences.includes(clientId) ||
      ((audiences.length > 1 || claims.azp != null) && claims.azp !== clientId) ||
      !Number.isFinite(claims.exp) || claims.exp <= now || claims.nbf > now + 30 ||
      claims.nonce !== nonce || !nonempty(claims.sub)) throw invalid;
  return { subject: claims.sub, email: nonempty(claims.email) ? claims.email : "" };
}

async function exchange(clientId, grant, signal, previous) {
  const res = await request(ISSUER + "/api/accounts/oauth/token", {
    method: "POST", signal, body: new URLSearchParams({ ...grant, client_id: clientId, resource: RESOURCE }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (data?.error === "invalid_grant") {
      throw Object.assign(new Error("ChatGPT 授权已失效，请重新登录。"), { code: "REAUTHORIZE" });
    }
    throw new Error("OpenAI 授权失败（HTTP " + res.status + "），请稍后重试。");
  }
  const scopes = typeof data?.scope === "string" ? data.scope.trim().split(/\s+/) : previous?.scopes;
  if (!scopes?.includes(DIRECT_SCOPE)) throw new Error("未获准使用 ChatGPT 订阅，请在授权页允许使用套餐额度。");
  const refresh = data.refresh_token ?? previous?.refresh;
  if (!nonempty(data.access_token) || !nonempty(refresh) || !Number.isFinite(data.expires_in) ||
      data.expires_in <= 0 || (data.token_type && String(data.token_type).toLowerCase() !== "bearer")) {
    throw new Error("OpenAI 授权响应不完整，请重新登录。");
  }
  return { access: data.access_token, refresh, scopes, idToken: data.id_token ?? previous?.idToken,
    expires: Date.now() + data.expires_in * 1000 };
}

function renew(registration, signal) {
  return exchange(registration.clientId, { grant_type: "refresh_token", refresh_token: registration.tokens.refresh },
    signal, registration.tokens);
}

async function revoke(registration) {
  const body = new URLSearchParams({ token: registration.tokens.refresh, token_type_hint: "refresh_token",
    client_id: registration.clientId });
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await delay(400);
    try {
      const response = await request(ISSUER + "/api/accounts/oauth/revoke", {
        method: "POST", body, signal: AbortSignal.timeout(4500),
      });
      if (response.status === 200) return true;
      if (response.status < 500) return false;
    } catch { /* retry transient failures without logging response data */ }
  }
  return false;
}

async function authorize({ hostId, saved, openExternal, signal }) {
  const state = random(), nonce = random(), verifier = random();
  const callback = Promise.withResolvers();
  let received = false;
  let redirect;
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Connection", "close");
    const finish = (status, text) => { res.statusCode = status; res.end(text); };
    let url;
    try { url = new URL(req.url, redirect); } catch { return finish(400, "无效请求"); }
    if (req.method !== "GET" || url.origin + url.pathname !== redirect || received) return finish(404, "无效请求");
    const query = url.searchParams;
    if (query.get("state") !== state || query.getAll("state").length !== 1) return finish(400, "授权状态不匹配，请返回原登录页。");
    received = true;
    const denied = query.get("error") === "access_denied";
    const issued = query.get("client_id") ?? saved?.clientId;
    const code = query.get("code");
    if (query.has("error") || !nonempty(code) || !nonempty(issued) || issued === DYNAMIC ||
        (saved && issued !== saved.clientId) || (query.has("iss") && query.get("iss") !== ISSUER)) {
      const reason = denied ? "已拒绝授权，未连接 ChatGPT。" : "授权回调不完整或账号不匹配，请重新登录。";
      callback.reject(new Error(reason));
      return finish(400, reason);
    }
    callback.resolve({ issued, code });
    finish(200, "已收到授权，请返回 PI Desktop 查看验证结果。可以关闭这个页面。");
  });
  try {
    signal.throwIfAborted();
    // Only the loopback port is variable in the registered redirect URI.
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    redirect = "http://127.0.0.1:" + server.address().port + CALLBACK;
    const url = new URL(ISSUER + "/api/accounts/authorize");
    url.search = new URLSearchParams({
      client_id: saved?.clientId || DYNAMIC,
      ...(saved ? {} : { agent_name_hint: "PI Desktop" }),
      ...(saved?.tokens?.idToken ? { id_token_hint: saved.tokens.idToken } : {}),
      ext_agent_host_id: hostId, response_type: "code", redirect_uri: redirect, resource: RESOURCE,
      scope: "openid profile email offline_access resource.invoke " + DIRECT_SCOPE,
      state, nonce, code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    }).toString();
    const cancel = () => callback.reject(new Error("登录已取消"));
    signal.addEventListener("abort", cancel, { once: true });
    try {
      signal.throwIfAborted();
      Promise.resolve().then(() => openExternal(url.href)).catch(() => callback.reject(new Error("无法打开浏览器，请检查默认浏览器设置。")));
      const { code, issued } = await callback.promise;
      const tokens = await exchange(issued, { grant_type: "authorization_code", code, code_verifier: verifier,
        redirect_uri: redirect }, signal);
      const identity = await verifyIdentity(tokens.idToken, issued, nonce, signal);
      if (saved?.subject && identity.subject !== saved.subject) throw new Error("登录账号与所选账号不一致，请选择添加账号。");
      return { ...identity, clientId: issued, tokens };
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

module.exports = { authorize, renew, revoke, RESOURCE };
