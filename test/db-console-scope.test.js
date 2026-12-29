"use strict";

// SQL 控制台默认库 / schema 下拉：选项映射（UiSelect 统一组件）回归

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-console.js"), "utf8");
const sandbox = { window: {}, escapeHtml: (value) => String(value == null ? "" : value) };
sandbox.window = sandbox;
vm.runInNewContext(source, sandbox, { filename: "db-panel-console.js" });
const DbConsole = sandbox.DbConsole;

test("库列表（MySQL/SQLite/ClickHouse）映射为库下拉选项", () => {
  const { kind, options } = DbConsole.scopeOptionsFrom([{ name: "main" }, { name: "bi_service" }]);
  assert.equal(kind, "db");
  assert.equal(JSON.stringify(options), JSON.stringify([{ value: "main", label: "main" }, { value: "bi_service", label: "bi_service" }]));
});

test("schema 列表（PostgreSQL/Oracle）映射为 Schema 下拉选项", () => {
  const { kind, options } = DbConsole.scopeOptionsFrom({ databases: [{ name: "postgres" }], schemas: ["public", "audit"] });
  assert.equal(kind, "schema");
  assert.equal(JSON.stringify(options), JSON.stringify([{ value: "public", label: "public" }, { value: "audit", label: "audit" }]));
});

test("无数据 / 非法输入时返回空选项且不抛错", () => {
  assert.equal(JSON.stringify(DbConsole.scopeOptionsFrom(null)), JSON.stringify({ kind: "schema", options: [] }));
  assert.equal(JSON.stringify(DbConsole.scopeOptionsFrom({ databases: [] })), JSON.stringify({ kind: "schema", options: [] }));
});

test("控制台外壳包含默认库/schema 下拉挂载点", () => {
  const viewsSource = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-views.js"), "utf8");
  const uiSelectSource = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "ui-select.js"), "utf8");
  const viewsSandbox = { escapeHtml: (value) => String(value == null ? "" : value) };
  viewsSandbox.window = viewsSandbox;
  const platformSource = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "platform.js"), "utf8");
  vm.runInNewContext(platformSource, viewsSandbox, { filename: "platform.js" });
  vm.runInNewContext(uiSelectSource, viewsSandbox, { filename: "ui-select.js" });
  vm.runInNewContext(viewsSource, viewsSandbox, { filename: "db-panel-views.js" });
  const html = viewsSandbox.DbViews.consoleShell({ dialect: "postgres" });
  assert.match(html, /<span class="dbc-scope"><\/span>/);
  assert.doesNotMatch(html, /<select/);
});
