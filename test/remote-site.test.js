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
  // 渲染模块改为按需加载：首屏不下载，也不用 prefetch 抢关键 CSS 的带宽。
  assert.doesNotMatch(html, /<script src="\/remote\/thinking-filter\.js"/);
  assert.doesNotMatch(html, /<script src="\/remote\/markdown\.js"/);
  assert.doesNotMatch(html, /rel="prefetch"/);
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  assert.match(app, /ensureRenderers/);
  assert.match(app, /loadScript\("thinking-filter\.js"\)/);
  assert.ok(html.indexOf("markdown.js") < html.indexOf("app.js"));
});

test("手机首屏是会话清单，会话页保留桌面层级的折叠与编辑入口", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  const html = fs.readFileSync(path.join(remoteRoot, "index.html"), "utf8");
  // 首屏是整台机器的会话清单，不再是桌面当前会话的镜像下拉框。
  assert.match(html, /id="session-list"/);
  assert.match(html, /id="list-body"/);
  assert.match(html, /id="back-to-list"/);
  assert.doesNotMatch(html, /id="project-select"/);
  assert.doesNotMatch(html, /id="session-select"/);
  assert.match(app, /type: "request_index"/);
  assert.match(app, /type: "subscribe"/);
  assert.match(app, /type: "unsubscribe"/);
  assert.match(app, /type: "edit_message"/);
  assert.match(app, /conversation-details/);
  assert.match(app, /toolDetails/);
  assert.doesNotMatch(app, /part\.type === "toolCall"\) return `调用工具/);
});

test("手机页面识别微信且只从 fragment 读取配对密钥", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  assert.match(app, /location\.hash/);
  assert.doesNotMatch(app, /location\.search/);
  assert.match(app, /MicroMessenger/);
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
