"use strict";

// 窗口按钮失效的根因回归：Chromium 计算 -webkit-app-region 的拖动区时按 DOM 顺序
// 覆盖，不看 z-index。#titlebar 若排在 #app 之前，#topbar 的 drag 区会把右上角
// 138px 盖成 HTCAPTION，三个窗口按钮就变成拖动条、点不动。

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HTML = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "index.html"), "utf8");
const BODY = HTML.slice(HTML.indexOf("<body>"));

test("#titlebar 排在 #app 之后", () => {
  const app = BODY.indexOf('<div id="app">');
  const titlebar = BODY.indexOf('<div id="titlebar"');
  assert.ok(app > -1 && titlebar > -1, "index.html 缺少 #app 或 #titlebar");
  assert.ok(titlebar > app, "#titlebar 必须在 #app 之后，否则窗口按钮被拖动区吞掉");
});

test("#titlebar 之后没有能覆盖它的 drag 区元素", () => {
  const tail = BODY.slice(BODY.indexOf('<div id="titlebar"'));
  assert.ok(!/app-region:\s*drag/.test(tail), "titlebar 之后出现 drag 区，窗口按钮会再次失效");
  assert.match(tail, /id="win-min"[\s\S]*id="win-max"[\s\S]*id="win-close"/);
});
