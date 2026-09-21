"use strict";

const assert = require("node:assert/strict");
const http = require("node:http");
const test = require("node:test");

const {
  proxyEnvForUrl,
  explicitEnvProxyUrl,
  parseScutilProxy,
  readOsProxyUrlText,
  detectProxyUrl,
  enableFetchProxy,
  disableFetchProxy,
} = require("../src/main/system-proxy");

test("scutil 输出解析出启用的代理", () => {
  const text = [
    "HTTPEnable : 1",
    "HTTPProxy : 127.0.0.1",
    "HTTPPort : 7897",
    "HTTPSEnable : 1",
    "HTTPSProxy : 127.0.0.1",
    "HTTPSPort : 7897",
  ].join("\n");
  assert.deepEqual(parseScutilProxy(text), {
    http: "http://127.0.0.1:7897",
    https: "http://127.0.0.1:7897",
  });
  assert.equal(readOsProxyUrlText(text), "http://127.0.0.1:7897");
});

test("scutil 未启用时返回空", () => {
  const text = "HTTPEnable : 0\nHTTPSEnable : 0\n";
  assert.deepEqual(parseScutilProxy(text), { http: null, https: null });
  assert.equal(readOsProxyUrlText(text), null);
});

test("显式环境变量优先且 HTTPS 在前", () => {
  assert.equal(explicitEnvProxyUrl({ HTTP_PROXY: "http://a:1" }), "http://a:1");
  assert.equal(explicitEnvProxyUrl({ http_proxy: "http://b:2", HTTPS_PROXY: "http://c:3" }), "http://c:3");
  assert.equal(explicitEnvProxyUrl({}), null);
});

test("代理环境变量含大小写与直连名单", () => {
  const env = proxyEnvForUrl("http://127.0.0.1:7897");
  assert.equal(env.HTTP_PROXY, "http://127.0.0.1:7897");
  assert.equal(env.http_proxy, "http://127.0.0.1:7897");
  assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7897");
  assert.equal(env.ALL_PROXY, "http://127.0.0.1:7897");
  assert.match(env.NO_PROXY, /127\.0\.0\.1/);
  assert.match(env.NO_PROXY, /localhost/);
});

test("显式环境变量直接采用，不探测", async () => {
  let probed = 0;
  const url = await detectProxyUrl({
    env: { HTTPS_PROXY: "http://10.0.0.9:8080" },
    probe: async () => { probed += 1; return true; },
  });
  assert.equal(url, "http://10.0.0.9:8080");
  assert.equal(probed, 0);
});

test("系统代理可连通时采用系统代理", async () => {
  const url = await detectProxyUrl({
    env: {},
    platform: "darwin",
    readOsProxy: async () => "http://127.0.0.1:7897",
    probe: async () => true,
  });
  assert.equal(url, "http://127.0.0.1:7897");
});

test("系统代理不可连通时按序回退到回环端口", async () => {
  const calls = [];
  const url = await detectProxyUrl({
    env: {},
    platform: "darwin",
    readOsProxy: async () => "http://127.0.0.1:7890",
    probe: async (host, port) => {
      calls.push(port);
      return port === 7897;
    },
    candidatePorts: [7890, 7897],
  });
  assert.equal(url, "http://127.0.0.1:7897");
  assert.deepEqual(calls, [7890, 7890, 7897]);
});

test("无可用代理时返回 null", async () => {
  const url = await detectProxyUrl({
    env: {},
    platform: "darwin",
    readOsProxy: async () => null,
    probe: async () => false,
    candidatePorts: [7890],
  });
  assert.equal(url, null);
});

function startTarget() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("target-ok");
    });
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function startForwardProxy() {
  const seen = [];
  const server = http.createServer((clientReq, clientRes) => {
    seen.push(clientReq.url);
    let target;
    try {
      target = new URL(clientReq.url);
    } catch {
      clientRes.writeHead(400);
      clientRes.end("bad proxy request");
      return;
    }
    const proxyReq = http.request(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: clientReq.method, headers: clientReq.headers },
      (proxyRes) => {
        clientRes.writeHead(proxyRes.statusCode, proxyRes.headers);
        proxyRes.pipe(clientRes);
      }
    );
    proxyReq.on("error", (error) => {
      clientRes.writeHead(502);
      clientRes.end(String(error && error.message ? error.message : error));
    });
    clientReq.pipe(proxyReq);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, seen }));
  });
}

test("fetch 接管后走代理、关闭后直连", async (t) => {
  disableFetchProxy(); // test_run 可能继承开发版主进程预加载的代理，先恢复原始 fetch
  const target = await startTarget();
  t.after(() => target.close());
  const targetPort = target.address().port;
  const { server: proxy, seen } = await startForwardProxy();
  t.after(() => proxy.close());
  const proxyPort = proxy.address().port;
  const saved = {};
  for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"]) {
    if (key in process.env) saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.NO_PROXY = "example.invalid";
  t.after(() => {
    for (const key of Object.keys(saved)) process.env[key] = saved[key];
    for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy", "NO_PROXY", "no_proxy"]) {
      if (!(key in saved)) delete process.env[key];
    }
    disableFetchProxy();
  });

  enableFetchProxy();
  const viaProxy = await fetch(`http://127.0.0.1:${targetPort}/hello`);
  assert.equal(await viaProxy.text(), "target-ok");
  assert.equal(seen.length, 1, "代理应收到绝对 URI 请求");
  assert.match(seen[0], new RegExp(`^http://127\\.0\\.0\\.1:${targetPort}/hello`));

  disableFetchProxy();
  const direct = await fetch(`http://127.0.0.1:${targetPort}/hello`);
  assert.equal(await direct.text(), "target-ok");
  assert.equal(seen.length, 1, "关闭后应直连，不再经过代理");
});
