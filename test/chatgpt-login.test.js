"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { test } = require("node:test");
const { createHash, generateKeyPairSync, sign } = require("node:crypto");
const { createChatGPTAccountService, createChatGPTStore } = require("../src/main/chatgpt-account");
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
const issuer = "https://auth.openai.com";
const scope = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
function fixture(t) {
  const agent = fs.mkdtempSync(path.join(os.tmpdir(), "siwc-test-"));
  const store = createChatGPTStore(agent);
  const net = globalThis.fetch;
  const state = { login: 0, refresh: 0, revoke: 0, claims: {}, client: "client1", subject: "person", mode: "ok" };
  const openExternal = async target => {
    const url = new URL(target);
    state.auth = url;
    const query = url.searchParams;
    const redirect = new URL(query.get("redirect_uri"));
    const issued = query.get("client_id");
    state.current = issued === "dynamic_agent_client" ? state.client : issued;
    if (state.mode === "browser") throw new Error("no browser");
    if (state.mode === "pending") return;
    redirect.searchParams.set("state", query.get("state"));
    redirect.searchParams.set("code", "mock");
    if (issued === "dynamic_agent_client" && state.mode !== "missing") redirect.searchParams.set("client_id", state.current);
    if (state.mode === "changed") redirect.searchParams.set("client_id", "wrong-client");
    if (state.mode === "denied") redirect.searchParams.set("error", "access_denied");
    if (state.mode === "wrong-state") {
      const wrong = new URL(redirect);
      wrong.searchParams.set("state", "wrong");
      assert.equal((await net(wrong)).status, 400);
    }
    await net(redirect);
  };
  globalThis.fetch = async (url, opts) => {
    if (url === issuer + "/.well-known/jwks.json") {
      return Response.json({ keys: [{ ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256" }] });
    }
    if (url === issuer + "/api/accounts/oauth/revoke") {
      state.revoke++;
      assert.equal(opts.body.get("token_type_hint"), "refresh_token");
      return new Response(null, { status: state.mode === "offline" ? 503 : 200 });
    }
    if (url === "https://api.openai.com/v1/models") {
      assert.equal(opts.headers.Authorization, "Bearer subscription");
      return Response.json({ models: [
        { slug: "gpt-6.3-astra", display_name: "GPT-6.3 Astra", visibility: "list", service_tiers: [{ id: "priority" }] },
        { slug: "hidden", visibility: "hide" }, { slug: "gpt-6.3-astra", visibility: "list" },
        { slug: "standard", visibility: "list" }] });
    }
    assert.equal(url, issuer + "/api/accounts/oauth/token");
    const body = opts.body;
    assert.equal(body.get("resource"), "https://api.openai.com/v1");
    assert.equal(body.get("client_id"), state.current);
    if (body.get("grant_type") === "refresh_token") {
      state.refresh++;
      assert.equal(body.has("scope"), false);
      if (state.mode === "expired") return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: "new-token", refresh_token: "rotated", expires_in: 3600 });
    }
    state.login++;
    const query = state.auth.searchParams;
    assert.equal(body.get("redirect_uri"), query.get("redirect_uri"));
    assert.equal(createHash("sha256").update(body.get("code_verifier")).digest("base64url"), query.get("code_challenge"));
    const jwt = encode({ alg: "RS256", kid: "test" }) + "." + encode({ iss: issuer, aud: state.current,
      nonce: query.get("nonce"), sub: state.subject, email: "test@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600, ...state.claims });
    const signed = sign("RSA-SHA256", Buffer.from(jwt), privateKey).toString("base64url");
    return Response.json({ id_token: jwt + "." + (state.mode === "bad-signature" ? "xxxx" : signed),
      access_token: "subscription", refresh_token: "fixture", expires_in: 3600, scope: state.mode === "scope" ? "openid" : scope });
  };
  t.after(() => { globalThis.fetch = net; fs.rmSync(agent, { recursive: true, force: true }); });
  return { state, store, service: createChatGPTAccountService({ getAgentDir: () => agent, openExternal }), agent };
}

test("SIWC registers PI Desktop, loads only visible models, reuses issued ID and revokes on logout", async t => {
  const { service, state, store } = fixture(t);
  state.mode = "wrong-state";
  await service.login();
  assert.equal(state.auth.origin + state.auth.pathname, issuer + "/api/accounts/authorize");
  const query = state.auth.searchParams;
  assert.equal(query.get("scope"), scope);
  assert.equal(query.get("agent_name_hint"), "PI Desktop");
  assert.equal(query.get("code_challenge_method"), "S256");
  assert.equal(query.get("client_id"), "dynamic_agent_client");
  assert.match(query.get("redirect_uri"), /^http:\/\/127.0.0.1:\d+\/auth\/callback$/);
  assert.match(query.get("ext_agent_host_id"), /^urn:uuid:/);
  await service.refreshModels();
  const status = service.status();
  assert.deepEqual(status.models, [{ id: "gpt-6.3-astra", fastTier: "priority" }, { id: "standard", fastTier: null }]);
  assert.doesNotMatch(JSON.stringify(status), /subscription|fixture|client1|access_token|idToken/);
  await service.setFastMode(true);
  assert.equal(store.current().fast, true);
  assert.equal((await service.logout()).revoked, true);
  assert.equal(service.status().connected, false);
  await assert.rejects(service.setFastMode(true));
  state.mode = "ok";
  await service.login(status.active);
  const again = state.auth.searchParams;
  assert.equal(again.get("client_id"), "client1");
  assert.equal(again.has("agent_name_hint"), false);
  assert.equal(again.get("ext_agent_host_id"), query.get("ext_agent_host_id"));
  assert.notEqual(again.get("nonce"), query.get("nonce"));
  assert.equal(service.status().fastMode, false);
  assert.equal(service.status().active, status.active);
});

test("account switching is isolated and rejects an incorrect returning identity or client", async t => {
  const { service, state, store } = fixture(t);
  await service.login();
  const original = service.status().active;
  state.client = "client2";
  state.subject = "other";
  await service.login();
  const second = service.status().active;
  assert.notEqual(original, second);
  assert.equal(service.status().accounts.length, 2);
  await assert.rejects(store.access(undefined, original));
  await assert.rejects(service.login(original), /不一致/);
  assert.equal(service.status().active, second);
  state.mode = "changed";
  await assert.rejects(service.login(original), /回调/);
  assert.equal(service.status().active, second);
});

for (const [mode, claims, pattern] of [
  ["bad-signature", {}, /身份校验/], ["wrong nonce", { nonce: "other" }, /身份校验/],
  ["expired id", { exp: 1 }, /身份校验/], ["wrong audience", { aud: "other" }, /身份校验/],
  ["wrong issuer", { iss: "other" }, /身份校验/], ["scope", {}, /套餐额度/],
  ["browser", {}, /浏览器/], ["denied", {}, /拒绝/], ["missing", {}, /回调/],
]) {
  test("SIWC leaves account disconnected on " + mode, async t => {
    const { service, state } = fixture(t);
    Object.assign(state, { mode, claims });
    await assert.rejects(service.login(), pattern);
    assert.equal(service.status().connected, false);
    if (["browser", "denied", "missing"].includes(mode)) assert.equal(state.login, 0);
  });
}

test("login cancellation and retry", async t => {
  const { service, state } = fixture(t);
  state.mode = "pending";
  const pending = service.login();
  await assert.rejects(service.login(), /正在进行/);
  while (!state.auth) await new Promise(r => setTimeout(r, 5));
  service.cancelLogin();
  await assert.rejects(pending, /取消/);
  state.mode = "ok";
  await service.login();
  assert.ok(service.status().connected);
});

test("parallel refresh, rotated token and invalid grant", async t => {
  const { service, state, store, agent } = fixture(t);
  await service.login();
  await store.change(d => { d.accounts[0].tokens.expires = 0; });
  await Promise.all([store.access(), createChatGPTStore(agent).access()]);
  assert.equal(state.refresh, 1);
  assert.equal(store.current().tokens.refresh, "rotated");
  state.mode = "expired";
  await store.change(d => { d.accounts[0].tokens.expires = 0; });
  await assert.rejects(store.access(), /已过期/);
  assert.equal(service.status().connected, false);
});

test("local logout completes with warning when revocation is unavailable", async t => {
  const { service, state } = fixture(t);
  await service.login();
  state.mode = "offline";
  assert.equal((await service.logout()).revoked, false);
  assert.equal(state.revoke, 2);
  assert.equal(service.status().connected, false);
});
