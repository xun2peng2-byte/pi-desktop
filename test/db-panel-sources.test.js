"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const sourceFile = path.join(__dirname, "..", "src", "renderer", "db-panel-sources.js");
const sourceCode = fs.readFileSync(sourceFile, "utf8");

function loadDbPanelSources(document) {
  const sandbox = {
    document,
    navigator: { clipboard: { writeText() {} } },
    DbViews: {
      contextMenu: () => "<div></div>",
      sourceDialog: () => "",
      groupPicker: () => "",
      driverProgress: () => "",
      icon: () => "",
    },
    DbConsole: { create: () => ({}) },
    escapeHtml: (value) => String(value),
    Event: class Event {},
    setTimeout,
    clearTimeout,
    innerWidth: 1200,
    innerHeight: 800,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(sourceCode, sandbox, { filename: sourceFile });
  return sandbox.DbPanelSources;
}

function createEnv(overrides = {}) {
  const dp = overrides.dp || { dialog: null, drivers: [], nodes: new Map(), tabs: [], tabSeq: 0 };
  return {
    dp,
    panelEl: () => ({ appendChild() {}, getBoundingClientRect: () => ({ width: 800, height: 600 }) }),
    renderTree() {},
    refreshSources() {},
    sourceById: () => null,
    toggleSourceNode() {},
    renderSideFoot() {},
    findNode: () => null,
    openConsoleTab() {},
    reloadSource() {},
    reloadGroup() {},
    openTableTab() {},
    renderTabs() {},
    renderContent() {},
    ctx: {
      api: {},
      toast() {},
      showErrorToast() {},
      confirmDialog: async () => true,
    },
    api: {},
    ...overrides,
  };
}

test("database source actions use the injected desktop API directly", async () => {
  assert.doesNotMatch(sourceCode, /env\.ctx\.env\.api|data-env\.ctx|db-env\.ctx/);

  const document = { body: { appendChild() {} }, createElement: () => ({}) };
  const DbPanelSources = loadDbPanelSources(document);
  const calls = [];
  let refreshed = 0;
  let removed = false;
  const dp = {
    dialog: {
      type: "source",
      source: { name: "Primary", type: "mysql" },
      el: {
        querySelectorAll: () => [],
        remove: () => { removed = true; },
      },
    },
    drivers: [],
    nodes: new Map(),
    tabs: [],
    tabSeq: 0,
  };
  const env = createEnv({
    dp,
    refreshSources: () => { refreshed += 1; },
  });
  env.ctx.api.dbSaveSource = async (payload, id) => {
    calls.push({ payload, id });
    return { ok: true };
  };

  const sources = DbPanelSources.create(env);
  await sources.saveSourceFromDialog();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.name, "Primary");
  assert.equal(calls[0].id, undefined);
  assert.equal(dp.dialog, null);
  assert.equal(removed, true);
  assert.equal(refreshed, 1);
});

test("Oracle 测试和保存使用相同的兼容模式与客户端目录配置", async () => {
  const result = {};
  const env = createEnv();
  env.dp.dialog = {
    source: { name: "Oracle", type: "oracle" },
    el: {
      querySelector: () => result,
      querySelectorAll: () => [
        { dataset: { field: "oracleAutoLegacy" }, type: "checkbox", checked: false },
        { dataset: { field: "oracleThick" }, type: "checkbox", checked: true },
        { dataset: { field: "oracleClientDir" }, value: "C:\\oracle\\client" },
      ],
      remove() {},
    },
  };
  const payloads = [];
  env.ctx.api.dbTestConnection = async (payload) => { payloads.push(payload); return { ok: true }; };
  env.ctx.api.dbSaveSource = async (payload) => { payloads.push(payload); return { ok: true }; };
  const actions = loadDbPanelSources({}).create(env);
  await actions.testConnectionInDialog();
  await actions.saveSourceFromDialog();
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    assert.equal(payload.oracleAutoLegacy, false);
    assert.equal(payload.oracleThick, true);
    assert.equal(payload.oracleClientDir, "C:\\oracle\\client");
  }
});

test("ClickHouse 明文直连选项同时用于测试和保存", async () => {
  const env = createEnv();
  env.dp.dialog = {
    source: { name: "ClickHouse", type: "clickhouse" },
    el: {
      querySelector: () => ({}),
      querySelectorAll: () => [{ dataset: { field: "allowInsecureHttp" }, type: "checkbox", checked: true }],
      remove() {},
    },
  };
  const payloads = [];
  env.ctx.api.dbTestConnection = async (payload) => { payloads.push(payload); return { ok: true }; };
  env.ctx.api.dbSaveSource = async (payload) => { payloads.push(payload); return { ok: true }; };
  const actions = loadDbPanelSources({}).create(env);
  await actions.testConnectionInDialog();
  await actions.saveSourceFromDialog();
  assert.deepEqual(payloads.map((payload) => payload.allowInsecureHttp), [true, true]);
});

test("SQL Server 测试与保存使用相同的 TLS、证书信任和数据库配置", async () => {
  const env = createEnv();
  env.dp.dialog = {
    source: { name: "SQL Server", type: "mssql" },
    el: {
      querySelector: () => ({}), remove() {},
      querySelectorAll: () => [
        { dataset: { field: "ssl.enabled" }, type: "checkbox", checked: true },
        { dataset: { field: "trustServerCertificate" }, type: "checkbox", checked: true },
        { dataset: { field: "database" }, value: "sales" },
        { dataset: { field: "port" }, value: "1433" },
      ],
    },
  };
  const payloads = [];
  env.ctx.api.dbTestConnection = async (payload) => { payloads.push(payload); return { ok: true }; };
  env.ctx.api.dbSaveSource = async (payload) => { payloads.push(payload); return { ok: true }; };
  const actions = loadDbPanelSources({}).create(env);
  await actions.testConnectionInDialog();
  await actions.saveSourceFromDialog();
  assert.equal(payloads.length, 2);
  for (const payload of payloads) {
    assert.equal(payload.ssl.enabled, true);
    assert.equal(payload.trustServerCertificate, true);
    assert.equal(payload.database, "sales");
    assert.equal(payload.port, 1433);
  }
});

test("database context menu dispatches data-ctx actions", async () => {
  let clickHandler = null;
  const menu = {
    className: "",
    innerHTML: "",
    style: {},
    firstElementChild: { getBoundingClientRect: () => ({ width: 180, height: 120 }) },
    addEventListener(type, handler) {
      if (type === "click") clickHandler = handler;
    },
    remove() {},
  };
  const document = {
    body: { appendChild() {} },
    createElement: () => menu,
    querySelectorAll: () => [],
  };
  const DbPanelSources = loadDbPanelSources(document);
  const source = { id: "source-1", name: "Primary", type: "mysql", runtime: { connected: true } };
  const treeNode = { dataset: { source: source.id, kind: "source" } };
  const dp = {
    dialog: null,
    drivers: [],
    nodes: new Map([[source.id, { children: ["table"] }]]),
    tabs: [],
    tabSeq: 0,
    ctxMenu: null,
  };
  let disconnected = null;
  let rendered = 0;
  const env = createEnv({
    dp,
    sourceById: (id) => id === source.id ? source : null,
    renderTree: () => { rendered += 1; },
  });
  env.ctx.api.dbDisconnect = async (id) => { disconnected = id; };

  const sources = DbPanelSources.create(env);
  sources.onPanelContextMenu({
    target: { closest: (selector) => selector === ".dbt-node" ? treeNode : null },
    preventDefault() {},
    clientX: 20,
    clientY: 30,
  });

  assert.equal(menu.className, "db-ctx-wrap");
  assert.equal(typeof clickHandler, "function");
  await clickHandler({
    target: {
      closest(selector) {
        assert.equal(selector, "[data-ctx]");
        return { dataset: { ctx: "connect" } };
      },
    },
  });

  assert.equal(disconnected, source.id);
  assert.equal(source.runtime.connected, false);
  assert.equal(dp.nodes.get(source.id).children, null);
  assert.equal(rendered, 1);
});

test("database context menu stays single-instance and removes orphaned wrappers", () => {
  const menus = [];
  function createMenu() {
    return {
      className: "",
      innerHTML: "",
      style: {},
      removed: false,
      firstElementChild: { getBoundingClientRect: () => ({ width: 180, height: 120 }) },
      addEventListener() {},
      remove() { this.removed = true; },
    };
  }
  const document = {
    body: { appendChild(menu) { menus.push(menu); } },
    createElement: createMenu,
    querySelectorAll(selector) {
      assert.equal(selector, ".db-ctx-wrap");
      return menus.filter((menu) => !menu.removed && menu.className === "db-ctx-wrap");
    },
  };
  const DbPanelSources = loadDbPanelSources(document);
  const source = { id: "source-1", name: "Primary", type: "mysql" };
  const treeNode = { dataset: { source: source.id, kind: "table", grp: "main", table: "users" } };
  const dp = {
    dialog: null,
    drivers: [],
    nodes: new Map(),
    tabs: [],
    tabSeq: 0,
    ctxMenu: null,
  };
  const sources = DbPanelSources.create(createEnv({
    dp,
    sourceById: (id) => id === source.id ? source : null,
  }));
  const event = {
    target: { closest: (selector) => selector === ".dbt-node" ? treeNode : null },
    preventDefault() {},
    clientX: 20,
    clientY: 30,
  };

  sources.onPanelContextMenu(event);
  sources.onPanelContextMenu(event);

  assert.equal(menus.length, 2);
  assert.equal(menus[0].removed, true);
  assert.equal(menus[1].removed, false);
  assert.equal(document.querySelectorAll(".db-ctx-wrap").length, 1);

  const orphan = createMenu();
  orphan.className = "db-ctx-wrap";
  menus.push(orphan);
  sources.closeCtxMenu();

  assert.equal(menus.every((menu) => menu.removed), true);
  assert.equal(dp.ctxMenu, null);
});
