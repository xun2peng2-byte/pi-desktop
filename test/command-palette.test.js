"use strict";

// 命令面板匹配打分 + 标题栏合并后的入口布局

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const rendererDir = path.join(__dirname, "..", "src", "renderer");
const source = fs.readFileSync(path.join(rendererDir, "command-palette.js"), "utf8");
const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");

function loadPalette() {
  const sandbox = {
    document: { addEventListener() {}, getElementById: () => null },
    PiPlatform: { isModKey: () => false, shortcut: (value) => value },
  };
  vm.runInNewContext(`${source}\nthis.CommandPalette = CommandPalette;`, sandbox, { filename: "command-palette.js" });
  return sandbox.CommandPalette;
}

test("连续子串优先于零散子序列，不匹配返回 -1", () => {
  const { score } = loadPalette();
  assert.ok(score("数据库", "数据") > score("数据源库", "数库"));
  assert.ok(score("git 管理", "git") > score("go into tree", "git"));
  assert.equal(score("终端", "git"), -1);
  assert.ok(score("Token 用量看板", "token") >= 0, "不区分大小写");
});

test("标签栏并入标题栏，窗口按钮仍在最右侧", () => {
  const titlebar = html.slice(html.indexOf('<div id="titlebar">'), html.indexOf('<div id="app">'));
  assert.match(titlebar, /<div id="tabbar">/);
  assert.match(titlebar, /class="tabbar-drag"/, "标签后保留可拖动窗口的空白段");
  assert.ok(titlebar.indexOf('id="tabbar"') < titlebar.indexOf('class="titlebar-controls"'));
});

test("低频入口移出标题栏：数据库 / 用量走「+」菜单与命令面板，会话管理进常规设置", () => {
  assert.equal(html.includes('id="btn-db"'), false);
  assert.equal(html.includes('id="btn-usage-dashboard"'), false);
  const settings = html.slice(html.indexOf('id="general-settings-overlay"'), html.indexOf('id="session-manager-overlay"'));
  assert.match(settings, /id="btn-session-manager"[^>]+data-general-panel="sessions"/);
  assert.match(html, /id="btn-command-palette"/);
});

test("长文本里靠后的连续子串仍算子串命中", () => {
  const { score } = loadPalette();
  assert.ok(score(`${"x".repeat(3000)}她说`, "她说") >= 5000);
  assert.ok(score("s-h-e scattered", "she") < 5000);
});
