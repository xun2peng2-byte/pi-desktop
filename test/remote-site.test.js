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
  // 会话页与桌面同构：每一轮把思考、说明、工具批次收进「分析与执行过程」，
  // 折叠区默认收起，工具行的图标取自与桌面共享的 tool-icons.js。
  assert.match(app, /turn-process/);
  assert.match(app, /分析与执行过程/);
  assert.match(app, /buildTurns/);
  assert.match(app, /window\.PiToolIcons/);
  assert.match(app, /loadScript\("tool-icons\.js"\)/);
  assert.doesNotMatch(app, /part\.type === "toolCall"\) return `调用工具/);
});

test("手机端的项目与会话选择是自绘抽屉，不用系统原生下拉", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  const html = fs.readFileSync(path.join(remoteRoot, "index.html"), "utf8");
  // 原生 <select> 在安卓上是一张灰白弹窗，与整页观感割裂。
  assert.doesNotMatch(html, /<select/);
  assert.doesNotMatch(app, /createElement\("select"\)/);
  assert.match(html, /id="project-filter"/);
  assert.match(html, /id="session-picker"/);
  assert.match(html, /id="picker"/);
  assert.match(app, /function openPicker/);
  assert.match(app, /openProjectFilter/);
  assert.match(app, /openSessionPicker/);
});

test("手机端能直接新建会话，并带上目标项目", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  const html = fs.readFileSync(path.join(remoteRoot, "index.html"), "utf8");
  assert.match(html, /id="new-session"/);
  assert.match(app, /type: "new_session"/);
  assert.match(app, /cwd: cwd \|\| ""/);
});

test("手机端可切换深浅主题，首屏脚本就把配色落到 <html>", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  const store = fs.readFileSync(path.join(remoteRoot, "remote-store.js"), "utf8");
  const css = fs.readFileSync(path.join(remoteRoot, "styles.css"), "utf8");
  const html = fs.readFileSync(path.join(remoteRoot, "index.html"), "utf8");
  assert.match(html, /id="theme-toggle"/);
  assert.match(store, /data-theme/);
  assert.match(store, /prefers-color-scheme/);
  // 站点 CSP 是 script-src 'self'，内联脚本会被拦掉，只能由首个外链脚本落色。
  assert.match(store, /applyTheme\(settings\(\)\.theme\)/);
  assert.match(css, /:root\[data-theme="light"\]/);
  assert.match(app, /THEME_ORDER/);
  assert.match(app, /watchSystemTheme/);
});

test("手机端能预览并下载项目文件，页面高度按真实可视区域算", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  const css = fs.readFileSync(path.join(remoteRoot, "styles.css"), "utf8");
  const html = fs.readFileSync(path.join(remoteRoot, "index.html"), "utf8");
  assert.match(html, /id="file-preview"/);
  assert.match(app, /type: "read_file"/);
  assert.match(app, /function saveFile/);
  // 微信 / QQ 内置浏览器里 100dvh 比可视区域高，输入框会被顶出屏幕。
  assert.match(app, /visualViewport/);
  assert.match(app, /--app-height/);
  assert.match(css, /var\(--app-height, 100dvh\)/);
});

test("隐藏的抽屉真的不显示：hidden 要压过按类写死的 display", () => {
  const css = fs.readFileSync(path.join(remoteRoot, "styles.css"), "utf8");
  // 底抽屉、遮罩、屏幕都靠 hidden 开关，而它们各自的类写死了 display，
  // 没有这条全局 !important 时「隐藏」的抽屉会照旧贴在输入框上（线上出现过）。
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important/);
});

test("桌面重启后手机要认出新的一代数据流并重新订阅", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  assert.match(app, /adoptDesktopGeneration/);
  assert.match(app, /payload\.epoch !== state\.epoch/);
  // 重启后订阅关系在桌面那边已经没了，必须重新订阅当前会话。
  assert.match(app, /subscribeSession\(state\.current\)/);
  // 乐观占位不能无限期挂着「发送中」。
  assert.match(app, /ECHO_TIMEOUT_MS/);
  assert.match(app, /reconcileEchoes/);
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
