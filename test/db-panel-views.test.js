"use strict";

// 数据库面板视图：统一封装下拉组件（.pv-select）在对话框 / 网格中的接入回归

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-views.js"), "utf8");
const uiSelectSource = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "ui-select.js"), "utf8");
const platformSource = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "platform.js"), "utf8");
const sandbox = { escapeHtml: (value) => String(value == null ? "" : value) };
sandbox.window = sandbox;
vm.runInNewContext(platformSource, sandbox, { filename: "platform.js" });
vm.runInNewContext(uiSelectSource, sandbox, { filename: "ui-select.js" });
vm.runInNewContext(source, sandbox, { filename: "db-panel-views.js" });
const DbViews = sandbox.DbViews;

test("Oracle 对话框提供旧版兼容配置并回显客户端目录", () => {
  const html = DbViews.sourceDialog({ type: "oracle", oracleThick: true, oracleClientDir: "C:\\oracle\\client" }, []);
  assert.match(html, /data-field="oracleThick" checked/);
  assert.match(html, /data-field="oracleClientDir" value="C:\\oracle\\client"/);
  assert.match(html, /Instant Client 19 Basic/);
  assert.doesNotMatch(html, /db-oracle-client-body" hidden/);
  assert.match(DbViews.sourceDialog({ type: "oracle" }, []), /db-oracle-client-body" hidden/);
  assert.doesNotMatch(DbViews.sourceDialog({ type: "mysql" }, []), /oracleThick/);
});

test("数据源对话框的 SSH 认证用封装下拉，并保留 data-field 隐藏输入", () => {
  const html = DbViews.sourceDialog({ type: "mysql", name: "db", ssh: { enabled: true, authType: "key" } }, []);
  assert.match(html, /class="pv-select db-select"/);
  assert.match(html, /data-field="ssh\.authType"/);
  assert.match(html, /value="key"/);
  // 当前值对应项高亮 + 触发器显示当前标签
  assert.match(html, /class="pv-select-option active" role="option" data-value="key"/);
  assert.match(html, /<span class="pv-select-value">私钥<\/span>/);
  assert.doesNotMatch(html, /<select/);
});

test("SSL 校验强度用封装下拉并回显当前模式", () => {
  const html = DbViews.sourceDialog({ type: "postgres", name: "pg", ssl: { enabled: true, mode: "require" } }, []);
  assert.match(html, /data-field="ssl\.mode"/);
  assert.match(html, /data-value="require"/);
  assert.match(html, /<span class="pv-select-value">require（要求加密连接）<\/span>/);
});

test("ClickHouse 明文 HTTP 直连选项默认关闭并提示传输风险", () => {
  const defaultHtml = DbViews.sourceDialog({ type: "clickhouse" }, []);
  assert.match(defaultHtml, /data-field="allowInsecureHttp"\s*\/><span>允许明文 HTTP 直连（密码与数据会明文传输，仅限可信网络）/);
  assert.match(DbViews.sourceDialog({ type: "clickhouse", allowInsecureHttp: true }, []), /data-field="allowInsecureHttp" checked/);
  assert.doesNotMatch(DbViews.sourceDialog({ type: "mysql" }, []), /allowInsecureHttp/);
});

test("网格的自动刷新与页大小使用同一封装下拉", () => {
  const html = DbViews.gridShell({ where: "", orderBy: [], pageSize: 500, autoRefresh: 15 });
  assert.match(html, /input type="hidden" data-select-input class="dbg-autorefresh" value="15"/);
  assert.match(html, /<span class="pv-select-value">每 15 秒<\/span>/);
  assert.match(html, /input type="hidden" data-select-input class="dbg-page-size" value="500"/);
  assert.match(html, /<span class="pv-select-value">500 \/ 页<\/span>/);
  assert.doesNotMatch(html, /<select/);
});
