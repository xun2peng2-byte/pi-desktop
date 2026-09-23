"use strict";

// 统一下拉组件（UiSelect）回归：
//   1) markup 结构 / 选中态 / 透传属性 / 分组 / 禁用 / 隐藏输入
//   2) 全应用不再有原生 <select>（统一组件约束）

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const rendererDir = path.join(__dirname, "..", "src", "renderer");
const source = fs.readFileSync(path.join(rendererDir, "ui-select.js"), "utf8");
const sandbox = { escapeHtml: (value) => String(value == null ? "" : value) };
sandbox.window = sandbox;
vm.runInNewContext(source, sandbox, { filename: "ui-select.js" });
const UiSelect = sandbox.UiSelect;

test("markup 输出统一结构、选中态与隐藏输入回写字段", () => {
  const html = UiSelect.markup({
    className: "demo-select",
    triggerId: "demo-trigger",
    valueId: "demo-value",
    menuId: "demo-menu",
    field: "demo.field",
    inputClass: "demo-input",
    name: "demo",
    value: "b",
    valueTip: true,
    tip: "示例下拉",
    options: [
      { value: "a", label: "甲" },
      { value: "b", label: "乙", attrs: { "data-demo": "b" } },
    ],
  });
  assert.match(html, /class="pv-select demo-select" data-tip="示例下拉"/);
  assert.match(html, /class="pv-select-trigger" id="demo-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="demo-menu"/);
  assert.match(html, /<span class="pv-select-value" id="demo-value" data-tip="乙">乙<\/span>/);
  assert.match(html, /class="pv-select-option active" role="option" data-value="b" data-label="乙" data-demo="b" aria-selected="true"/);
  assert.match(html, /class="pv-select-option" role="option" data-value="a" data-label="甲" aria-selected="false"/);
  assert.match(html, /<input type="hidden" data-select-input data-field="demo\.field" class="demo-input" value="b" data-select-name="demo" \/>/);
});

test("分组（本地/远端/标签）与禁用态可用", () => {
  const html = UiSelect.markup({
    value: "",
    disabled: true,
    options: [{ value: "", label: "全部分支" }],
    groups: [
      { label: "本地", options: [{ value: "main", label: "main" }] },
      { label: "标签", options: [{ value: "v1", label: "v1" }] },
      { label: "空组", options: [] },
    ],
  });
  assert.match(html, /<button type="button" class="pv-select-trigger" aria-haspopup="listbox" aria-expanded="false" aria-controls="pv-select-menu-\d+" disabled>/);
  assert.match(html, /<div class="pv-select-group">本地<\/div>/);
  assert.match(html, /<div class="pv-select-group">标签<\/div>/);
  assert.doesNotMatch(html, /空组/);
  assert.match(html, /value="v1"/);
});

test("可搜索下拉只为指定菜单渲染搜索框和空结果提示", () => {
  const html = UiSelect.markup({
    name: "provider", value: "all", searchPlaceholder: "搜索供应商",
    options: [{ value: "all", label: "全部 Provider" }, { value: "a", label: "甲" }],
  });
  assert.match(html, /type="search" class="pv-select-search" aria-label="搜索供应商"/);
  assert.match(html, /class="pv-select-no-results" hidden/);
  assert.doesNotMatch(UiSelect.markup({ options: [{ value: "a", label: "甲" }] }), /pv-select-search/);
});

test("menu 缺省自动生成 aria-controls 与菜单 id（供辅助技术与测试定位）", () => {
  const html = UiSelect.markup({ value: "a", options: [{ value: "a", label: "A" }] });
  const id = /aria-controls="([^"]+)"/.exec(html);
  assert.ok(id, "缺少 aria-controls");
  assert.match(html, new RegExp(`<div id="${id[1]}" class="pv-select-menu hidden"`));
  assert.match(html, /aria-selected="true"/);
});

test("全应用渲染层不再存在原生 select/option/optgroup", () => {
  const offenders = [];
  for (const file of fs.readdirSync(rendererDir)) {
    if (!file.endsWith(".js")) continue;
    const text = fs.readFileSync(path.join(rendererDir, file), "utf8");
    if (/<select[\s>]/i.test(text) || /<option[\s>]/i.test(text) || /<optgroup[\s>]/i.test(text) || /createElement\(\s*["']select["']\s*\)/i.test(text)) {
      offenders.push(file);
    }
  }
  assert.deepEqual(offenders, []);
});

test("渲染清单在消费者之前加载 ui-select.js", () => {
  const manifest = fs.readFileSync(path.join(rendererDir, "renderer-script-manifest.js"), "utf8");
  const index = manifest.indexOf('"ui-select.js"');
  assert.ok(index > 0, "manifest 缺少 ui-select.js");
  assert.ok(index < manifest.indexOf('"app.js"'), "ui-select.js 必须早于 app.js / 各面板脚本");
});
