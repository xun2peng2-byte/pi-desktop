"use strict";

// 网格本地能力（剪贴板 / 页内查找 / 本地列过滤）的纯函数回归

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-grid.js"), "utf8");
const start = source.indexOf("  function matchesLocalFilters(tab,");
const end = source.indexOf("\n  function fkItemsFor", start);
const context = vm.createContext({ ...require("../src/renderer/db-grid-model"), escapeHtml: (value) => String(value) });
const helpers = vm.runInContext(
  `${source.slice(start, end)}; ({ visibleColumns, cellRawText, newRowRawText, tsvCell, parseTsvGrid, matchesLocalFilters, shortValue })`,
  context
);

function tabFixture() {
  return {
    columns: [{ name: "id" }, { name: "name" }, { name: "note" }],
    hiddenCols: new Set(["note"]),
    rows: [
      { id: 1, name: "Alice", note: "x" },
      { id: 2, name: "Bob", note: "y" },
    ],
    edits: new Map([[1, { name: { value: "Bobby", isNull: false } }]]),
    newRows: [{ values: { id: 3, name: null } }],
  };
}

test("TSV 复制对制表符/引号/换行加引号", () => {
  assert.equal(helpers.tsvCell("plain"), "plain");
  assert.equal(helpers.tsvCell('a\tb'), '"a\tb"');
  assert.equal(helpers.tsvCell('say "hi"'), '"say ""hi"""');
  assert.equal(helpers.tsvCell(null), "");
});

test("粘贴解析支持引号与行列结构，并去掉尾部空行", () => {
  const grid = (text) => JSON.parse(JSON.stringify(helpers.parseTsvGrid(text)));
  assert.deepEqual(grid("1\tAlice\n2\tBob\n"), [["1", "Alice"], ["2", "Bob"]]);
  assert.deepEqual(grid('"a\tb"\tc\nd\te'), [["a\tb", "c"], ["d", "e"]]);
  assert.deepEqual(grid("1,2\n3,4"), [["1", "2"], ["3", "4"]]);
  assert.deepEqual(grid('"say ""hi"""'), [['say "hi"']]);
});

test("单元格文本取待提交更改，隐藏列不参与可见列", () => {
  const tab = tabFixture();
  assert.deepEqual(helpers.visibleColumns(tab).map((c) => c.name), ["id", "name"]);
  assert.equal(helpers.cellRawText(tab, 0, "name"), "Alice");
  assert.equal(helpers.cellRawText(tab, 1, "name"), "Bobby"); // edits 覆盖
  assert.equal(helpers.cellRawText(tab, 1, "note"), "y"); // 隐藏列仍可取原始值
  assert.equal(helpers.newRowRawText(tab, 0), "3 "); // 可见列 id + name(null)
});

test("本地列过滤 = / ≠ 生效，多个条件取交集", () => {
  const tab = tabFixture();
  assert.equal(helpers.matchesLocalFilters(tab, 0, new Map()), true);
  assert.equal(helpers.matchesLocalFilters(tab, 0, new Map([["name", { op: "eq", value: "Alice" }]])), true);
  assert.equal(helpers.matchesLocalFilters(tab, 1, new Map([["name", { op: "eq", value: "Alice" }]])), false);
  assert.equal(helpers.matchesLocalFilters(tab, 1, new Map([["name", { op: "ne", value: "Alice" }]])), true);
  const both = new Map([["id", { op: "eq", value: "1" }], ["name", { op: "eq", value: "Alice" }]]);
  assert.equal(helpers.matchesLocalFilters(tab, 0, both), true);
  assert.equal(helpers.matchesLocalFilters(tab, 1, both), false);
});

test("长值截断用于 chip 展示", () => {
  assert.equal(helpers.shortValue("short"), "short");
  assert.equal(helpers.shortValue("x".repeat(30)), "x".repeat(18) + "…");
});
