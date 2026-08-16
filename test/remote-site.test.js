"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const remoteRoot = path.join(__dirname, "..", "deploy", "pi-desktop-site", "site", "remote");
const deployRoot = path.join(__dirname, "..", "deploy", "pi-desktop-site");

test("手机远程页面过滤原生和跨 part 思考内容", () => {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(remoteRoot, "thinking-filter.js"), "utf8"), { window });
  assert.equal(window.PiRemoteThinkingFilter.visibleMessageText({
    role: "assistant",
    content: [
      { type: "thinking", thinking: "private" },
      { type: "text", text: "<think>hidden" },
      { type: "text", text: "</think>visible" },
    ],
  }), "visible");
});

test("手机页面先加载思考过滤器再加载应用脚本", () => {
  const html = fs.readFileSync(path.join(remoteRoot, "index.html"), "utf8");
  assert.ok(html.indexOf("thinking-filter.js") < html.indexOf("app.js"));
});

test("Caddy 网关部署不监听宿主机端口，并公开手机页与中继", () => {
  const compose = fs.readFileSync(path.join(deployRoot, "compose.caddy-gateway.yaml"), "utf8");
  const nginx = fs.readFileSync(path.join(deployRoot, "nginx-remote.conf"), "utf8");
  const caddy = fs.readFileSync(path.join(deployRoot, "caddy-remote-routes.caddyfile"), "utf8");
  assert.match(compose, /name: \$\{PI_DESKTOP_CADDY_NETWORK/);
  assert.match(compose, /pi-desktop-remote-relay/);
  assert.match(compose, /pi-desktop-remote-site/);
  assert.doesNotMatch(compose, /^\s+ports:/m);
  assert.match(nginx, /location = \/healthz/);
  assert.match(nginx, /connect-src 'self' wss:/);
  assert.match(caddy, /redir https:\/\/routercode\.top\{uri\} 308/);
  assert.match(caddy, /handle_path \/remote\/\*/);
  assert.match(caddy, /path \/remote-ws/);
});
