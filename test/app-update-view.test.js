// 在真实渲染脚本上验证手动安装和自动重启渠道的提示、错误与文件名转义。
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { readManifest } = require("../tools/renderer-bundle");

const renderer = path.resolve(__dirname, "../src/renderer");
const script = file => fs.readFileSync(path.join(renderer, file), "utf8");
const windowContext = { window: {} };
vm.runInNewContext(script("markdown.js"), windowContext);
const view = vm.createContext({ escapeHtml: windowContext.window.Markdown.escapeHtml });
vm.runInContext(script("app-update-view.js"), view);

const MAC_UPDATE = Object.freeze({
  mode: "http", packageType: "mac-dmg", latestVersion: "1.5.38", currentVersion: "1.5.37",
  size: 256 * 1024 * 1024, behind: 1, notes: "<script>title</script>",
});

test("更新脚本及其依赖在合并产物和开发模式使用同一顺序", () => {
  const files = readManifest(renderer);
  const relevant = ["app-update-view.js", "app-updates.js", "app-release-notes.js", "app-about.js", "bootstrap.js"];
  assert.deepEqual(Array.from(files).filter(file => relevant.includes(file)), relevant);
});

test("GitHub Mac 展示安装包大小、校验进度和手动安装说明", () => {
  const message = view.updateStatusMarkup(MAC_UPDATE);
  assert.match(message, /下载并打开 DMG/);
  assert.match(message, /256\.00 MB/);
  assert.match(message, /拖入「应用程序」/);
  assert.match(message, /临时签名.*未经 Apple 公证/);
  assert.match(message, /&lt;script&gt;title/);
  assert.doesNotMatch(message, /重启|<script>/);
  assert.equal(view.updatePhaseTitle("download", MAC_UPDATE), "正在下载 DMG");
  assert.equal(view.updatePhaseTitle("verify", MAC_UPDATE), "正在校验安装包");
});

test("Mac 下载后显示真实安装路径，需要先退出再替换，并且可以关闭窗口", () => {
  const message = view.manualInstallMarkup({ installerPath: "/Downloads/<PI & Desktop>.dmg" });
  assert.match(message, /安装包已校验并打开/);
  assert.match(message, /退出 PI Desktop.*拖入「应用程序」.*替换/);
  assert.match(message, /id="upd-close"/);
  assert.match(message, /&lt;PI &amp; Desktop&gt;\.dmg/);
  assert.doesNotMatch(message, /自动重启|更新完成|应用即将退出/);
});

test("安装包校验或打开失败提供重试，检查失败或已是最新时禁止下载", () => {
  const failure = view.failedUpdateMarkup({ error: "校验失败", detail: "<bad>", steps: ["检查清单"] });
  assert.match(failure, /校验失败.*检查清单.*&lt;bad&gt;.*重试/);
  for (const item of [{ ...MAC_UPDATE, error: "签名无效" }, { ...MAC_UPDATE, behind: 0 }]) {
    const html = view.updateStatusMarkup(item);
    assert.match(html, /检查更新/);
    assert.doesNotMatch(html, /upd-apply|下载并打开/);
  }
});

test("Git、独立站点整包和 Windows 增量包继续显示更新并重启", () => {
  const git = { mode: "git", isRepo: true, behind: 1, commits: [], branch: "main" };
  const delta = { ...MAC_UPDATE, packageType: "app-delta" };
  const bundle = { ...MAC_UPDATE, packageType: "app-bundle" };
  for (const item of [git, delta, bundle]) {
    const html = view.updateStatusMarkup(item);
    assert.match(html, /更新并重启/);
    assert.doesNotMatch(html, /DMG|临时签名/);
  }
  assert.match(view.updateStatusMarkup(delta), /增量更新约/);
  assert.match(view.completedUpdateMarkup({ http: true, steps: [] }), /自动重新打开/);
});
