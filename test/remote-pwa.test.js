"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const remoteRoot = path.join(__dirname, "..", "deploy", "pi-desktop-site", "site", "remote");

test("PWA 安装三件套完整且图标真实存在", () => {
  const html = fs.readFileSync(path.join(remoteRoot, "index.html"), "utf8");
  assert.match(html, /rel="manifest" href="manifest\.webmanifest"/);
  assert.match(html, /rel="apple-touch-icon"/);
  const manifest = JSON.parse(fs.readFileSync(path.join(remoteRoot, "manifest.webmanifest"), "utf8"));
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "./");
  const sizes = manifest.icons.map((icon) => icon.sizes);
  assert.ok(sizes.includes("192x192"));
  assert.ok(sizes.includes("512x512"));
  for (const icon of manifest.icons) {
    const file = fs.readFileSync(path.join(remoteRoot, icon.src));
    assert.deepEqual(file.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  }
});

test("Service Worker 覆盖离线壳与后台推送唤醒", () => {
  const sw = fs.readFileSync(path.join(remoteRoot, "sw.js"), "utf8");
  assert.match(sw, /addEventListener\("install"/);
  assert.match(sw, /addEventListener\("fetch"/);
  assert.match(sw, /addEventListener\("push"/);
  assert.match(sw, /addEventListener\("notificationclick"/);
  assert.match(sw, /showNotification/);
  for (const asset of ["app.js", "index.html", "styles.css", "remote-store.js"]) assert.ok(sw.includes(asset));
});

test("手机端实现增量同步、乐观回显与多路中继", () => {
  const app = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
  assert.match(app, /type: "hello"/);
  assert.match(app, /type: "resync"/);
  assert.match(app, /catchup/);
  assert.match(app, /relayUrls/);
  assert.match(app, /__pending/);
  assert.match(app, /requestAnimationFrame/);
  assert.match(app, /show-more/);
  assert.match(app, /push_subscribe/);
  assert.match(app, /push_config/);
  assert.match(app, /localStorage/);
  // 会话缓存放 IndexedDB，指数退避重连，回到前台立即补齐。
  assert.match(app, /RemoteStore\.loadSession/);
  assert.match(app, /RemoteStore\.saveSession/);
  assert.match(app, /RECONNECT_MAX_MS/);
  assert.match(app, /visibilitychange/);
  assert.match(app, /type: "hello_device"/);
  assert.match(app, /type: "subscribe"/);
  assert.match(app, /type: "edit_message"/);
  assert.match(app, /conversation-details/);
  assert.match(app, /toolDetails/);
  assert.match(app, /location\.hash/);
  assert.doesNotMatch(app, /location\.search/);
  assert.match(app, /MicroMessenger/);
});
