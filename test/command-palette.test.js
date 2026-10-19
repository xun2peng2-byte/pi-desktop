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

test("DSH 布局：没有标题栏标签页，拖动区是左栏品牌行，窗口按钮浮在右上角", () => {
  const controls = html.slice(html.indexOf('<div id="titlebar"'), html.indexOf('<div id="app">'));
  assert.equal(html.includes('id="tabbar"'), false);
  assert.equal(html.includes('id="wtabs"'), false);
  assert.match(controls, /class="window-controls"/);
  assert.match(controls, /id="win-min"[\s\S]*id="win-max"[\s\S]*id="win-close"/);
  assert.match(html, /class="sidebar-brand" id="titlebar-drag"/);
});

test("工具入口在左栏底部：Git / 数据库 / Artifacts / 用量 / 终端在中栏打开，会话管理进常规设置", () => {
  const nav = html.slice(html.indexOf('class="sidebar-nav"'), html.indexOf('class="sidebar-bottom"'));
  for (const view of ["git", "db", "artifacts", "usage"]) assert.match(nav, new RegExp(`data-nav-view="${view}"`));
  assert.match(nav, /id="btn-terminal"/);
  const settings = html.slice(html.indexOf('id="general-settings-overlay"'), html.indexOf('id="session-manager-overlay"'));
  assert.match(settings, /id="btn-session-manager"[^>]+data-general-panel="sessions"/);
  assert.match(html, /id="btn-command-palette"/);
});

test("长文本里靠后的连续子串仍算子串命中", () => {
  const { score } = loadPalette();
  assert.ok(score(`${"x".repeat(3000)}她说`, "她说") >= 5000);
  assert.ok(score("s-h-e scattered", "she") < 5000);
});
